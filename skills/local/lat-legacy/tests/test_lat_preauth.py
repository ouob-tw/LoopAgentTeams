"""CLI contract tests for lat-preauth.py: temp HOME/XDG config, temp Git repos, fake session,
and a temp suite-gate record store standing in for the host's gate."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
import unittest.mock
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/lat-preauth.py'
sys.path.insert(0, str(Path(__file__).resolve().parent))
import cached_script  # noqa: E402
SUITE_GATE = Path(__file__).resolve().parents[2] / 'three-tier-testing-legacy/scripts/suite-gate.py'
REVIEW_SIZE = Path(__file__).resolve().parents[1] / 'scripts/review-size.py'
INSTALLER = Path(__file__).resolve().parents[4] / 'scripts/install-skills.py'
PANEL = Path(__file__).resolve().parents[1] / 'herdr-panel/lat_panel.py'
SESSION = '11111111-1111-4111-8111-111111111111'
SUITES = [{'command': 'uv run pytest', 'cwd': '.'}, {'command': 'bun test', 'cwd': 'web'}]


def load_suite_gate():
    return load_script(SUITE_GATE)


def load_script(path):
    spec = importlib.util.spec_from_file_location(f'{path.stem}_for_tests', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# Fixture Git ignores the host's Git config and hooks, so pushes to the temp remote run no
# installed hook.
# Its own author too: a host without a global identity or a domain name has none to guess.
GIT_ENV = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@t', GIT_COMMITTER_NAME='t',
               GIT_COMMITTER_EMAIL='t@t')


def git(cwd, *args):
    return subprocess.run(['git', '-c', f'core.hooksPath={os.devnull}', '-C', str(cwd), *args],
                          check=True, capture_output=True, text=True, env=GIT_ENV).stdout.strip()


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
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': SUITES}))
        git(self.repo, 'add', 'a.txt', '.suite-gate.json')
        git(self.repo, 'commit', '-q', '-m', 'first')
        self.gate_state = self.root / 'gate-state'
        self.config = self.root / 'xdg'
        self.global_file = self.config / 'lat' / 'preauth.toml'
        self.project_file = self.repo / '.lat' / 'preauth.toml'
        self.sessions = self.repo / '.lat' / 'sessions'
        self.script = SCRIPT

    def run_tool(self, *args, cwd=None, path=None, wait=True):
        environment = {key: value for key, value in os.environ.items()
                       if key not in ('CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID')}
        environment.update(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config),
                           GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                           XDG_STATE_HOME=str(self.root / 'state'),
                           SUITE_GATE_STATE_DIR=str(self.gate_state))
        environment.pop('SUITE_GATE_CONFIG', None)
        if path:
            environment['PATH'] = path
        environment['CLAUDE_CODE_SESSION_ID'] = SESSION
        command = cached_script.command(self.script, *args)
        if not wait:
            return subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, cwd=cwd or self.repo, env=environment)
        return subprocess.run(command, capture_output=True, text=True, cwd=cwd or self.repo,
                              env=environment, timeout=60)

    def check(self, action, *extra, **kwargs):
        result = self.run_tool('check', '--action', action, *extra, '--json', **kwargs)
        self.assertEqual(result.stderr, '')
        verdict = json.loads(result.stdout)
        self.assertEqual(result.returncode, 0 if verdict['verdict'] == 'allow' else 1)
        return verdict

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def session(self, *, status='active', history=0, integration='dev', tickets=('313',),
                hcom_name='orch', **extra):
        ledger = self.repo / '.lat' / 'ledgers' / 'round.json'
        self.write(ledger, json.dumps({'integration_branch': integration,
                                       'items': [{'ticket': t} for t in tickets]}))
        record = dict(status=status, history=[{}] * history, ledger_path=str(ledger),
                      hcom_name=hcom_name, decisions_path=str(self.repo / '.lat' / 'decisions'),
                      **extra)
        self.write(self.sessions / f'{SESSION}.json', json.dumps(record))


    def commit(self, message, name='b.txt'):
        (self.repo / name).write_text(message + '\n')
        git(self.repo, 'add', name)
        git(self.repo, 'commit', '-q', '-m', message)
        return git(self.repo, 'rev-parse', 'HEAD')

    def gate_record(self, ref='HEAD', suites=SUITES, passed=True):
        """A record in the temp gate store, fingerprinted the way the gate computes it."""
        gate = load_suite_gate()
        registry = gate.load_registry(self.repo) or {}
        self.gate_state.mkdir(exist_ok=True)
        with open(self.gate_state / 'ledger.jsonl', 'a') as ledger:
            for suite in suites:
                fingerprint = gate.suite_fingerprint(self.repo, registry, suite,
                                                     git(self.repo, 'rev-parse', ref))
                ledger.write(json.dumps({'fingerprint': fingerprint, 'reusable': passed,
                                         'exit_code': 0 if passed else 1}) + '\n')


class LayerTests(PreauthCase):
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
        verdict = self.check('merge', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'allow')
        self.assertEqual(verdict['reasons'], [])

    def test_keys_resolve_one_by_one_and_name_their_layer(self):
        self.write(self.global_file,
                   '[actions.merge]\nallow = false\nbranches = ["dev"]\nsource = "G-1"\n')
        self.write(self.project_file, '[actions.merge]\nallow = true\nsource = "P-2"\n')
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev')
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn('allow merge dev — basis: ', result.stdout)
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
                self.assertEqual(verdict['reason_kinds'], ['allow-false'])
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


class AppearanceTests(PreauthCase):
    """`appearance` is a standing permission: allow or false only, no branch or gate conditions."""

    def test_allow_unset_false_and_project_over_global(self):
        for label, global_text, project_text, verdict, kind in (
                ('unset', None, None, 'ask', 'unset'),
                ('global allow', 'allow = true\n', None, 'allow', None),
                ('global false', 'allow = false\n', None, 'ask', 'allow-false'),
                ('project false over global allow', 'allow = true\n', 'allow = false\n',
                 'ask', 'allow-false'),
                ('project allow over global false', 'allow = false\n', 'allow = true\n',
                 'allow', None)):
            with self.subTest(label):
                for path, text in ((self.global_file, global_text),
                                   (self.project_file, project_text)):
                    if text is None:
                        path.unlink(missing_ok=True)
                    else:
                        self.write(path, f'[actions.appearance]\n{text}source = "S"\n')
                result = self.check('appearance')
                self.assertEqual(result['verdict'], verdict, result)
                self.assertEqual(result['reason_kinds'], [kind] if kind else [])
                if verdict == 'allow':
                    self.assertEqual(len(result['basis']), 1)
                    self.assertIn('allow=true from ', result['basis'][0])

    def test_show_lists_it(self):
        self.assertIn('  [actions.appearance] (not set; asks)', self.run_tool('show').stdout)
        self.write(self.global_file, '[actions.appearance]\nallow = true\nsource = "G-9"\n')
        self.assertIn('[actions.appearance]\n    allow = true  ← global (source G-9)',
                      self.run_tool('show').stdout)

    def test_invalid_values_ask_like_other_actions(self):
        self.write(self.project_file, '[actions.appearance]\nallow = true\n')
        for text, reason in (('allow = "yes"\n', '`allow` must be true or false'),
                             ('branches = ["dev"]\n', '`branches` is not for appearance'),
                             ('target = "x"\n', '`target` is not for appearance'),
                             ('alow = true\n', 'unknown key `alow`')):
            with self.subTest(text):
                self.write(self.global_file, f'[actions.appearance]\n{text}')
                result = self.check('appearance')
                self.assertEqual(result['verdict'], 'ask')
                self.assertTrue(any(reason in item for item in result['reasons']), result)
                self.assertIn(reason, self.run_tool('show').stdout)

    def test_grant_refuses_branches(self):
        result = self.run_tool('grant', '--layer', 'global', '--action', 'appearance',
                               '--branches', 'dev', '--source', 'X-1')
        self.assertEqual(result.returncode, 1)
        self.assertIn('--branches is not for appearance', result.stderr)

    def test_do_and_auto_record_refuse_it(self):
        self.write(self.global_file, '[actions.appearance]\nallow = true\n')
        self.session()
        for args in (('do', '--action', 'appearance', '--commit', 'x', '--', 'true'),
                     ('record', '--action', 'appearance', '--commit', 'x', '--basis', 'b',
                      '--result', 'succeeded')):
            with self.subTest(args[0]):
                result = self.run_tool(*args)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn('appearance is a standing permission to cite', result.stderr)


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
        self.assertEqual(self.check('merge', '--branch', 'dev')['verdict'], 'allow')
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
                self.assertEqual(verdict['verdict'], 'ask')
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


class ConditionTests(PreauthCase):
    def test_merge_asks_for_a_rerun_only_pre_merge_run_until_a_review_result_names_it(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.session()
        head = git(self.repo, 'rev-parse', 'HEAD')
        fingerprint = 'abad1dea' * 8
        self.gate_state.mkdir(exist_ok=True)
        with open(self.gate_state / 'ledger.jsonl', 'a') as records:
            records.write(json.dumps({
                'kind': 'affected-summary', 'purpose': 'pre-merge', 'run_id': 'b' * 32,
                'commit': head, 'tree': git(self.repo, 'rev-parse', 'HEAD^{tree}'),
                'passed': True, 'exit_code': 0, 'reusable': False, 'rerun_only': [
                    {'kind': 'affected', 'dir': 'web', 'fingerprint': fingerprint,
                     'failed_first': ['web/tests/a.test.ts']}]}) + '\n')
        verdict = self.check('merge', '--branch', 'dev', '--commit', 'HEAD')
        self.assertEqual((verdict['verdict'], verdict['reason_kinds']), ('ask', ['condition']))
        self.assertIn('PASSED ONLY ON RERUN (failed first: web/tests/a.test.ts; record '
                      f'{fingerprint[:12]})', verdict['reasons'][0])
        self.assertIn(f'--rerun-ack {fingerprint[:12]} --note', verdict['reasons'][0])
        self.assertEqual(self.check('merge', '--branch', 'dev')['verdict'], 'allow',
                         'without --commit there is no version to look up')
        ledger = self.repo / '.lat' / 'ledgers' / 'round.json'
        self.write(ledger, json.dumps({'integration_branch': 'dev', 'items': [{'ticket': '313'}],
                                       'reviews': [{'row': 1, 'rerun_acks': ['abad1dea0000']}]}))
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', 'HEAD')['verdict'],
                         'ask', 'another fingerprint does not count')
        self.write(ledger, json.dumps({'integration_branch': 'dev', 'items': [{'ticket': '313'}],
                                       'reviews': [{'row': 1, 'rerun_acks': [fingerprint[:12]]}]}))
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', 'HEAD')['verdict'],
                         'allow')

    def test_merge_of_a_first_try_pre_merge_run_is_not_held(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.gate_state.mkdir(exist_ok=True)
        (self.gate_state / 'ledger.jsonl').write_text(json.dumps({
            'kind': 'affected-summary', 'purpose': 'pre-merge', 'run_id': 'c' * 32,
            'commit': git(self.repo, 'rev-parse', 'HEAD'), 'passed': True, 'exit_code': 0,
            'reusable': False, 'rerun_only': []}) + '\n')
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', 'HEAD')['verdict'],
                         'allow')

    def test_merge_branch_must_be_listed(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        verdict = self.check('merge', '--branch', 'main')
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertIn('branch `main` is not in actions.merge.branches', verdict['reasons'][0])
        self.write(self.global_file, '[actions.merge]\nallow = true\n')
        self.assertIn('no layer sets actions.merge.branches',
                      self.check('merge', '--branch', 'dev')['reasons'])

    def test_each_reason_carries_its_kind(self):
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n')
        verdict = self.check('merge', '--branch', 'main')
        self.assertEqual(verdict['reason_kinds'], ['allow-false', 'condition'])
        self.write(self.project_file, '[actions.merge]\nallow = true\n')
        self.assertEqual(self.check('merge', '--branch', 'dev')['reason_kinds'], ['unset'])
        self.assertEqual(self.check('spend')['reason_kinds'], ['always-ask'])
        self.write(self.project_file, '[actions.merge]\noops = 1\n')
        self.assertEqual(set(self.check('merge', '--branch', 'dev')['reason_kinds']), {'error'})
        self.write(self.project_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.assertEqual(self.check('merge', '--branch', 'dev')['reason_kinds'], [])

    def test_gate_and_checkout_reasons_are_conditions(self):
        self.allow_all()
        self.gate_record(suites=SUITES[:1])
        verdict = self.check('install-host')
        self.assertEqual(verdict['reason_kinds'], ['condition'] * len(verdict['reasons']))
        git(self.repo, 'checkout', '-q', '-b', 'side')
        self.commit('side work', 'side.txt')
        verdict = self.check('deploy-prod')
        self.assertIn('HEAD is not the tip of integration branch `dev`', verdict['reasons'])
        self.assertEqual(set(verdict['reason_kinds']), {'condition'})
        git(self.repo, 'checkout', '-q', 'dev')
        self.write(self.project_file, '')
        self.session()
        verdict = self.check('deploy-test')
        self.assertIn('the project layer does not set actions.deploy-test.target',
                      verdict['reasons'])
        self.assertEqual(set(verdict['reason_kinds']), {'condition'})

    def allow_all(self):
        self.write(self.global_file, ''.join(f'[actions.{name}]\nallow = true\n' for name in
                                             ('deploy-test', 'deploy-prod', 'install-host')))
        self.write(self.project_file, '[actions.deploy-test]\ntarget = "staging on :9000"\n')
        self.session()

    def test_main_checkout_at_integration_tip_with_passing_gate_allows(self):
        self.allow_all()
        self.gate_record()
        head = git(self.repo, 'rev-parse', 'HEAD')
        for action in ('deploy-test', 'deploy-prod', 'install-host'):
            with self.subTest(action=action):
                verdict = self.check(action)
                self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
                self.assertIn('integration branch `dev` from the round ledger', verdict['basis'])
                self.assertIn(f'every registered full suite passed for {head[:12]}',
                              verdict['basis'])

    def test_allowed_deploy_and_install_point_to_the_notice_command(self):
        self.allow_all()
        self.gate_record()
        for action in ('deploy-test', 'deploy-prod', 'install-host'):
            with self.subTest(action=action):
                verdict = self.check(action)
                self.assertIn('next_steps', verdict)
                steps = verdict['next_steps']
                for word in ('lat-preauth.py notice --text', 'event id', '--started', 'action',
                             'after-notice', 'record --kind auto', '--notice-before',
                             '--notice-after', 'lat-preauth.py now', '--controller-workspace'):
                    self.assertIn(word, steps)
                self.assertNotIn('--last 1', steps)
                result = self.run_tool('check', '--action', action)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines()[1], 'Next steps: ' + steps)

    def test_merge_and_ask_output_has_no_next_steps(self):
        self.allow_all()
        for action, extra in (('merge', ('--branch', 'dev')), ('install-host', ())):
            with self.subTest(action=action):
                verdict = self.check(action, *extra)
                self.assertNotIn('next_steps', verdict)
                result = self.run_tool('check', '--action', action, *extra)
                self.assertEqual(len(result.stdout.splitlines()), 1)
                self.assertNotIn('Next steps:', result.stdout)

    def test_deploy_and_install_check_the_gate(self):
        self.allow_all()
        self.gate_record(suites=SUITES[:1])
        head = git(self.repo, 'rev-parse', 'HEAD')
        for action in ('deploy-test', 'deploy-prod', 'install-host'):
            with self.subTest(action=action):
                self.assertEqual(self.check(action)['reasons'], (
                    [f'no rollback method is set for {action}; a full suite is required']
                    if action != 'install-host' else []) + [
                    f'no passing full-suite record for {head[:12]}: bun test (in web)'])

    def test_a_suite_with_depends_on_keeps_its_pass_until_its_paths_change(self):
        suites = [{'command': 'bun test', 'cwd': 'web', 'depends_on': ['lib/**']},
                  {'command': 'uv run pytest', 'cwd': 'api', 'depends_on': []}]
        for folder in ('web', 'api', 'lib', 'docs'):
            (self.repo / folder).mkdir()
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': suites}))
        git(self.repo, 'add', '.suite-gate.json')
        self.commit('scoped suites', 'api/a.txt')
        self.allow_all()
        self.gate_record(suites=suites)
        docs = self.commit('docs only', 'docs/guide.md')
        lib = self.commit('library', 'lib/util.txt')
        for action in ('deploy-prod', 'install-host'):
            with self.subTest(action=action, change='docs'):
                git(self.repo, 'reset', '-q', '--hard', docs)
                verdict = self.check(action)
                self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            with self.subTest(action=action, change='lib'):
                git(self.repo, 'reset', '-q', '--hard', lib)
                self.assertEqual(self.check(action)['reasons'], (
                    [f'no rollback method is set for {action}; a full suite is required']
                    if action != 'install-host' else []) + [
                    f'no passing full-suite record for {lib[:12]}: bun test (in web)'])

    def test_deploy_commit_must_be_head(self):
        self.allow_all()
        self.gate_record()
        first = git(self.repo, 'rev-parse', 'HEAD')
        self.commit('later')
        self.gate_record()
        self.assertEqual(self.check('deploy-prod', '--commit', first)['reasons'],
                         [f'commit `{first}` is not HEAD'])

    def test_linked_worktree_asks(self):
        self.allow_all()
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'side', str(linked))
        reasons = self.check('install-host', cwd=linked)['reasons']
        self.assertIn(f'{linked} is not the main checkout', reasons)

    def test_head_off_the_integration_tip_asks(self):
        self.allow_all()
        git(self.repo, 'switch', '-q', '-c', 'side')
        (self.repo / 'b.txt').write_text('b\n')
        git(self.repo, 'add', 'b.txt')
        git(self.repo, 'commit', '-q', '-m', 'side')
        self.assertIn('HEAD is not the tip of integration branch `dev`',
                      self.check('deploy-prod')['reasons'])

    def test_unknown_integration_branch_asks(self):
        self.allow_all()
        self.session(integration=None)
        self.assertIn('integration branch unknown (the round ledger names none and no layer '
                      'sets integration_branch)', self.check('install-host')['reasons'])

    def test_integration_branch_setting_fills_a_null_ledger_value(self):
        self.allow_all()
        self.gate_record()
        self.session(integration=None)
        self.write(self.global_file, 'integration_branch = "main"\n' +
                   self.global_file.read_text())
        self.write(self.project_file, 'integration_branch = "dev"\n' +
                   self.project_file.read_text())
        verdict = self.check('install-host')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        self.assertIn('integration branch `dev` from project integration_branch',
                      verdict['basis'])
        self.assertIn('  integration_branch = "dev"  ← project', self.run_tool('show').stdout)

    def test_ledger_integration_branch_wins_over_the_setting(self):
        self.allow_all()
        self.gate_record()
        self.write(self.project_file, 'integration_branch = "main"\n' +
                   self.project_file.read_text())
        verdict = self.check('install-host')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        self.assertIn('integration branch `dev` from the round ledger', verdict['basis'])

    def test_integration_branch_setting_must_be_a_name(self):
        self.allow_all()
        self.write(self.project_file, 'integration_branch = ""\n')
        self.assertIn('integration_branch must be a branch name',
                      ' '.join(self.check('install-host')['reasons']))

    def test_deploy_test_needs_the_project_target(self):
        self.allow_all()
        self.write(self.project_file, '')
        self.write(self.global_file, '[actions.deploy-test]\nallow = true\ntarget = "x"\n')
        self.assertIn('the project layer does not set actions.deploy-test.target',
                      self.check('deploy-test')['reasons'])
        self.assertNotIn('target = "x"', self.run_tool('show').stdout)

    def test_show_and_check_name_the_project_target_over_the_global_one(self):
        self.allow_all()
        self.write(self.global_file, self.global_file.read_text().replace(
            '[actions.deploy-test]\n', '[actions.deploy-test]\ntarget = "production"\n'))
        self.assertIn('target="staging on :9000" from project [actions.deploy-test]',
                      self.check('deploy-test')['basis'])
        out = self.run_tool('show').stdout
        self.assertIn('    target = "staging on :9000"  ← project', out)
        self.assertNotIn('production', out)


class TimeWindowTests(PreauthCase):
    """`check` runs through a shim that freezes the tool's clock; the real clock is never read."""
    WINDOW = 'hours = "01:00-08:00"\ntimezone = "Asia/Taipei"\n'
    ALLOW = '[actions.merge]\nallow = true\nbranches = ["dev"]\n'

    def setUp(self):
        super().setUp()
        self.script = self.root / 'frozen-preauth.py'
        self.script.write_text(
            'from datetime import datetime\n'
            'import importlib.util, os\n'
            f'spec = importlib.util.spec_from_file_location("lat_preauth", {str(SCRIPT)!r})\n'
            'module = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(module)\n'
            'module.current_time = lambda: datetime.fromisoformat(os.environ["FROZEN_NOW"])\n'
            'raise SystemExit(module.main())\n')

    def merge_at(self, moment, *extra):
        with patch.dict(os.environ, FROZEN_NOW=moment):
            return self.check('merge', '--branch', 'dev', *extra)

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

    def test_the_narrowest_window_wins_and_an_inherited_one_still_binds(self):
        self.write(self.global_file, self.ALLOW + self.WINDOW)
        self.write(self.project_file, '[actions.merge]\nallow = true\n')
        self.verdicts((('2026-10-30T03:00:00+08:00', 'allow'), ('2026-10-30T09:00:00+08:00', 'ask')))
        self.write(self.project_file, '[actions.merge]\nhours = "09:00-10:00"\n'
                                      'timezone = "Asia/Taipei"\n')
        self.verdicts((('2026-10-30T03:00:00+08:00', 'ask'), ('2026-10-30T09:00:00+08:00', 'allow')))

    def test_hours_and_timezone_resolve_key_by_key_and_each_names_its_layer(self):
        self.write(self.global_file, self.ALLOW + self.WINDOW)
        self.write(self.project_file, '[actions.merge]\nhours = "02:00-04:00"\n')
        self.verdicts((('2026-10-30T03:00:00+08:00', 'allow'), ('2026-10-30T01:30:00+08:00', 'ask')))
        self.assertIn('now 03:00 is inside actions.merge.hours 02:00-04:00 from project, '
                      'timezone Asia/Taipei from global',
                      self.merge_at('2026-10-30T03:00:00+08:00')['basis'])
        self.write(self.project_file, '[actions.merge]\ntimezone = "UTC"\n')
        self.verdicts((('2026-10-30T03:00:00+00:00', 'allow'), ('2026-10-30T03:00:00+08:00', 'ask')))

    def test_a_bad_value_in_a_wider_layer_is_still_a_setting_error(self):
        self.write(self.global_file, '[actions.merge]\ntimezone = "Mars/Base"\n')
        self.write(self.project_file, self.ALLOW + self.WINDOW)
        verdict = self.merge_at('2026-10-30T03:00:00+08:00')
        self.assertEqual(set(verdict['reason_kinds']), {'error'})

    def test_an_appearance_window_asks_outside_and_allows_inside(self):
        self.write(self.global_file, f'[actions.appearance]\nallow = true\n{self.WINDOW}')
        for moment, verdict in (('2026-01-01T02:00:00+08:00', 'allow'),
                                ('2026-01-01T09:00:00+08:00', 'ask')):
            with self.subTest(moment), patch.dict(os.environ, FROZEN_NOW=moment):
                self.assertEqual(self.check('appearance')['verdict'], verdict)

    def test_allow_false_stays_even_inside_the_window(self):
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n'
                   + self.WINDOW)
        verdict = self.merge_at('2026-10-30T03:00:00+08:00')
        self.assertEqual(verdict['reason_kinds'], ['allow-false'])

    def test_inside_the_window_deploy_prod_keeps_its_fixed_conditions(self):
        git(self.repo, 'switch', '-q', '-c', 'side')
        self.commit('side work')
        self.session()
        self.write(self.project_file, '[actions.deploy-prod]\nallow = true\n' + self.WINDOW)
        with patch.dict(os.environ, FROZEN_NOW='2026-10-30T03:00:00+08:00'):
            verdict = self.check('deploy-prod')
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertIn('HEAD is not the tip of integration branch `dev`', verdict['reasons'])
        self.assertTrue(any('no passing full-suite record' in item for item in verdict['reasons']))


class NoticeCase(PreauthCase):
    """`notice` against a stub hcom that keeps its agents, sends and events in files."""
    TEXT = 'about to install the host skills'

    def setUp(self):
        super().setUp()
        self.session()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.agents = self.root / 'agents.json'
        self.mode = self.root / 'mode'
        self.events = self.root / 'events.jsonl'
        self.sends = self.root / 'sends.log'
        self.set_agents([{'name': 'orch'}, {'name': 'kela'}])
        self.mode.write_text('ok')
        self.events.write_text('')
        hcom = self.bin / 'hcom'
        hcom.write_text(f'#!{sys.executable}\n' + (
            'import datetime, json, sys\n'
            f'agents, mode = open({str(self.agents)!r}).read(), open({str(self.mode)!r}).read()\n'
            'if sys.argv[1] == "list":\n'
            '    if agents == "FAIL": sys.exit(1)\n'
            '    print(agents); sys.exit()\n'
            'if sys.argv[1] == "send":\n'
            f'    open({str(self.sends)!r}, "a").write(json.dumps(sys.argv[2:]) + "\\n")\n'
            '    if mode == "fail": print("No active agent for @kela", file=sys.stderr); sys.exit(1)\n'
            '    args = sys.argv[2:]\n'
            '    text = args[args.index("--") + 1]\n'
            '    to = [a[1:] for a in args if a.startswith("@")]\n'
            '    count = {"dup": 2, "silent": 0}.get(mode, 1)\n'
            f'    with open({str(self.events)!r}, "a") as out:\n'
            '        for _ in range(count):\n'
            '            out.write(json.dumps(dict(id=500 + len(open(' + repr(str(self.events)) + ').read().splitlines()),'
            ' type="message", ts=datetime.datetime.now(datetime.timezone.utc).isoformat(),'
            ' data={"from": "orch", "mentions": to, "delivered_to": to, "scope": "mentions", "text": text})) + "\\n")\n'
            '    sys.exit()\n'
            'if sys.argv[1] == "events": sys.stdout.write(open(' + repr(str(self.events)) + ').read())\n'))
        hcom.chmod(0o755)

    def set_agents(self, agents):
        self.agents.write_text(agents if isinstance(agents, str) else json.dumps(agents))

    def other_sessions(self, *rows):
        for name, status in rows:
            self.write(self.sessions / f'{name}-session.json',
                       json.dumps(dict(status=status, hcom_name=name)))

    def notice(self, *extra, text=None):
        return self.run_tool('notice', '--text', text or self.TEXT, *extra,
                             path=f'{self.bin}:{os.environ["PATH"]}')

    def sent(self):
        return [json.loads(line) for line in self.sends.read_text().splitlines()] \
            if self.sends.exists() else []


class NoticeTests(NoticeCase):
    def test_sends_to_live_controllers_and_prints_the_event_id_of_this_message(self):
        self.other_sessions(('kela', 'active'), ('old', 'ended'))
        self.events.write_text(json.dumps(dict(
            id=7, type='message', ts='2020-01-01T00:00:00+00:00',
            data={'from': 'orch', 'mentions': ['kela'], 'delivered_to': ['kela'], 'scope': 'mentions',
                  'text': self.TEXT})) + '\n')  # an older, identical message
        result = self.notice()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '501\n')
        self.assertEqual(self.sent(), [['@kela', '--intent', 'inform', '--name', 'orch', '--',
                                        self.TEXT]])

    def test_tagged_controller_sends_as_its_name_and_matches_its_base_name(self):
        self.session(hcom_name='tag-orch')
        self.other_sessions(('tag-kela', 'active'))
        self.set_agents([{'name': 'tag-orch', 'base_name': 'orch'},
                         {'name': 'tag-kela', 'base_name': 'kela'}])
        result = self.notice()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sent()[0][:5], ['@tag-kela', '--intent', 'inform', '--name',
                                              'tag-orch'])

    def test_to_names_the_recipients(self):
        result = self.notice('--to', 'kela')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sent(), [['@kela', '--intent', 'inform', '--name', 'orch', '--',
                                        self.TEXT]])

    def test_a_named_recipient_not_live_fails_without_a_partial_send(self):
        result = self.notice('--to', 'kela', 'gone')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertIn('not live on HCOM: gone', result.stderr)
        self.assertEqual(self.sent(), [])

    def test_recorded_controllers_hcom_no_longer_has_are_skipped(self):
        self.other_sessions(('kela', 'active'), ('vuho', 'active'))
        result = self.notice()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('not sent to vuho', result.stderr)
        self.assertEqual(self.sent()[0][0], '@kela')

    def test_no_other_live_controller_sends_nothing_and_prints_a_none_id(self):
        self.other_sessions(('vuho', 'active'))  # recorded, but HCOM no longer has it
        result = self.notice()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'none-1\n')
        self.assertIn('no other live controller to notify', result.stderr)
        self.assertIn('vuho', result.stderr)
        self.assertEqual(self.sent(), [])
        self.assertEqual(self.notice().stdout, 'none-2\n')
        [first, _] = [json.loads(line) for line in next(
            (self.repo / '.lat' / 'preauth-records').glob('*-no-recipient.jsonl')
        ).read_text().splitlines()]
        self.assertEqual((first['sender'], first['recorded'], first['not_live']),
                         ('orch', ['vuho'], ['vuho']))

    def test_a_malformed_agent_list_is_not_taken_as_no_one_live(self):
        self.other_sessions(('kela', 'active'))
        for agents in ([None, {}], [{}], [{'name': None}], [{'name': ''}]):
            with self.subTest(agents=agents):
                self.set_agents(json.dumps(agents))
                result = self.notice()
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, '')
                self.assertIn('malformed agent list', result.stderr)

    def test_a_named_recipient_that_is_not_live_still_fails(self):
        self.other_sessions(('vuho', 'active'))
        result = self.notice('--to', 'vuho')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertEqual(self.sent(), [])

    def test_naming_only_a_gone_agent_or_yourself_fails(self):
        for names in (['gone'], ['orch']):
            with self.subTest(names=names):
                result = self.notice('--to', *names)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, '')
        self.assertEqual(self.sent(), [])

    def test_hcom_send_failure_fails_without_an_id(self):
        self.other_sessions(('kela', 'active'))
        self.mode.write_text('fail')
        result = self.notice()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertIn('No active agent for @kela', result.stderr)

    def test_a_send_that_left_no_event_fails_even_with_an_older_identical_message(self):
        self.other_sessions(('kela', 'active'))
        self.mode.write_text('silent')
        self.events.write_text(json.dumps(dict(
            id=7, type='message', ts='2020-01-01T00:00:00+00:00',
            data={'from': 'orch', 'mentions': ['kela'], 'delivered_to': ['kela'], 'scope': 'mentions',
                  'text': self.TEXT})) + '\n')
        result = self.notice()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertIn('not found in hcom events', result.stderr)

    def test_two_identical_new_messages_are_ambiguous(self):
        self.other_sessions(('kela', 'active'))
        self.mode.write_text('dup')
        result = self.notice()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertIn('cannot tell which', result.stderr)

    def test_unreadable_hcom_or_unknown_sender_fails(self):
        self.other_sessions(('kela', 'active'))
        for agents in ('FAIL', json.dumps({'error': 'x'})):
            with self.subTest(agents=agents):
                self.set_agents(agents)
                result = self.notice()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, '')
        self.set_agents([{'name': 'orch'}, {'name': 'kela'}])
        self.session(hcom_name='')
        result = self.notice()
        self.assertEqual(result.returncode, 1)
        self.assertIn('sender is unknown', result.stderr)
        self.assertEqual(self.sent(), [])

    def test_empty_text_fails(self):
        self.other_sessions(('kela', 'active'))
        result = self.notice(text='  ')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.sent(), [])


@unittest.skipUnless(INSTALLER.is_file(), 'needs the repo copy of scripts/install-skills.py')
class CrossRepoTests(NoticeCase):
    """The controller's session lives in repo A (self.repo); the action happens in repo B."""
    STARTED = '2026-10-25T10:05:00+00:00'

    def setUp(self):
        super().setUp()
        self.other = self.root / 'other'
        self.other.mkdir()
        git(self.other, 'init', '-q', '-b', 'dev')
        git(self.other, 'config', 'user.email', 't@example.com')
        git(self.other, 'config', 'user.name', 'T')
        git(self.other, 'commit', '-q', '--allow-empty', '-m', 'first')
        self.other_records = self.other / '.lat' / 'preauth-records'
        self.cross = ('--workspace', str(self.other), '--controller-workspace', str(self.repo))
        self.records_file = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
        self.write(self.repo / '.lat' / 'decisions' / 'D-1.md',
                   '# Q\n- status: answered\n\n'
                   + ANSWER.format(time='2026-10-25T00:30:34+08:00', id='D-1'))

    def tool(self, *args, **kwargs):
        return self.run_tool(*args, path=f'{self.bin}:{os.environ["PATH"]}', **kwargs)

    def in_other(self, name, status='active', stem=None):
        self.write(self.other / '.lat' / 'sessions' / f'{stem or name + "-session"}.json',
                   json.dumps(dict(status=status, hcom_name=name)))

    def record_merge(self, *extra, **kwargs):
        return self.tool('record', '--kind', 'manual', '--action', 'merge', '--branch', 'dev',
                         '--commit', 'abc123', '--question', 'D-1', '--result', 'succeeded',
                         *extra, **kwargs)

    def install_flow(self, *flags, **kwargs):
        """Before-notice, `now`, after-notice, record: the steps of a sub-second action."""
        before = self.tool('notice', '--text', 'before', *flags, **kwargs)
        self.assertEqual(before.returncode, 0, before.stderr)
        started = self.tool('now')
        self.assertEqual(started.returncode, 0, started.stderr)
        after = self.tool('notice', '--text', 'after', *flags, **kwargs)
        self.assertEqual(after.returncode, 0, after.stderr)
        return self.record_install(started.stdout.strip(), before.stdout.strip(),
                                   after.stdout.strip(), *flags, **kwargs)

    def record_install(self, started, before, after, *flags, **kwargs):
        return self.tool('record', '--action', 'install-host', '--commit', 'abc123', '--basis',
                         'allow install-host', '--result', 'succeeded', '--started', started,
                         '--notice-before', before, '--notice-after', after, *flags, **kwargs)

    def entries(self):
        return [json.loads(line) for line in self.records_file.read_text().splitlines()]

    def test_without_the_controller_workspace_a_foreign_repo_is_refused_with_the_way_out(self):
        for label, result in (
                ('notice', self.tool('notice', '--text', 'x', '--workspace', str(self.other))),
                ('record', self.record_merge('--workspace', str(self.other))),
                ('report', self.tool('report', '--workspace', str(self.other)))):
            with self.subTest(label):
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn('--controller-workspace', result.stderr)
        self.assertEqual(self.sent(), [])
        self.assertFalse(self.other_records.exists())

    def test_check_notice_record_and_report_all_work_across_repos(self):
        self.write(self.other / '.lat' / 'preauth.toml',
                   '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.assertEqual(self.check('merge', '--branch', 'dev', '--workspace',
                                    str(self.other))['verdict'], 'allow')
        notice = self.tool('notice', '--text', self.TEXT, *self.cross)
        self.assertEqual(notice.returncode, 0, notice.stderr)
        result = self.record_merge(*self.cross)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([entry.get('action_repo') for entry in self.entries()], [str(self.other)])
        self.assertFalse(self.other_records.exists())
        for flags in ((), self.cross):
            with self.subTest(flags=flags):
                report = self.tool('report', *flags)
                self.assertEqual(report.returncode, 0, report.stderr)
                self.assertIn(f'merge dev abc123（動作在 {self.other}）：succeeded', report.stdout)

    def test_a_push_in_another_repo_uses_that_repos_ledgers_not_this_ones(self):
        self.write(self.other / '.lat' / 'preauth.toml',
                   '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        git(self.other, 'commit', '-q', '--allow-empty', '-m', 'feat: b work (#77)')
        with self.subTest('B has no ledger with the ticket'):
            self.write(self.repo / '.lat' / 'ledgers' / 'a-r1.json',
                       json.dumps({'items': [{'ticket': '#77'}]}))
            verdict = self.check('push', '--branch', 'dev', '--workspace', str(self.other))
            self.assertEqual(verdict['verdict'], 'ask')
            self.assertIn('a ticket on no LAT ledger in this repo', ' '.join(verdict['reasons']))
            self.assertNotIn('no active round ledger', ' '.join(verdict['reasons']))
        with self.subTest('B has a ledger with the ticket'):
            self.write(self.other / '.lat' / 'ledgers' / 'b-r1.json',
                       json.dumps({'items': [{'ticket': '#77'}]}))
            [reason] = self.check('push', '--branch', 'dev',
                                  '--workspace', str(self.other))['reasons']
            self.assertIn('"first" (no ticket)', reason)
            self.assertNotIn('b work', reason)

    def test_identity_comes_from_the_controller_and_recipients_cover_both_repos(self):
        self.other_sessions(('kela', 'active'))
        self.in_other('zono')
        self.in_other('gone', status='ended')
        self.in_other('orch')  # the same controller's older record in B
        self.in_other('fake', stem=SESSION)  # B must not decide who this session is
        self.set_agents([{'name': 'orch'}, {'name': 'kela'}, {'name': 'zono'}, {'name': 'fake'}])
        result = self.tool('notice', '--text', self.TEXT, *self.cross)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sent(), [['@kela', '@zono', '--intent', 'inform', '--name', 'orch',
                                        '--', self.TEXT]])

    def test_no_one_to_notify_is_logged_with_the_controller_and_accepted_by_record(self):
        result = self.install_flow(*self.cross)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sent(), [])
        self.assertTrue((self.repo / '.lat' / 'preauth-records' /
                         f'{SESSION}-r1-no-recipient.jsonl').is_file())
        self.assertFalse(self.other_records.exists())
        self.assertEqual(self.entries()[0]['action_repo'], str(self.other))

    def test_the_action_repo_defaults_to_the_current_directory(self):
        result = self.record_merge('--controller-workspace', str(self.repo), cwd=self.other)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.entries()[0]['action_repo'], str(self.other))

    def test_a_workspace_outside_git_is_refused_before_anything_is_sent(self):
        self.other_sessions(('kela', 'active'))
        outside = self.root / 'plain'
        outside.mkdir()
        flags = ('--workspace', str(outside), '--controller-workspace', str(self.repo))
        for label, result in (('notice', self.tool('notice', '--text', 'x', *flags)),
                              ('record', self.record_merge(*flags))):
            with self.subTest(label):
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn('not in a Git repository', result.stderr)
        self.assertEqual(self.sent(), [])
        self.assertFalse(self.records_file.exists())

    def test_the_same_repo_keeps_the_single_repo_record(self):
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'side', str(linked))
        cases = (('no flag', ()),
                 ('flag names the same repo', ('--controller-workspace', str(self.repo))),
                 ('a worktree of the controller repo',
                  ('--workspace', str(linked), '--controller-workspace', str(self.repo))))
        for label, flags in cases:
            with self.subTest(label):
                self.records_file.unlink(missing_ok=True)
                result = self.record_merge(*flags)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(set(self.entries()[0]),
                                 {'at', 'kind', 'action', 'target', 'commit', 'question', 'result'})
                self.assertNotIn('動作在', self.tool('report').stdout)

    def test_an_action_in_a_worktree_of_the_other_repo_records_its_main_checkout(self):
        linked = self.root / 'other-linked'
        git(self.other, 'worktree', 'add', '-q', '-b', 'side', str(linked))
        result = self.record_merge('--workspace', str(linked), '--controller-workspace',
                                   str(self.repo))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.entries()[0]['action_repo'], str(self.other))

    def test_older_records_still_read(self):
        self.write(self.records_file, json.dumps(dict(
            at='2026-10-25T10:00:00+00:00', kind='auto', action='merge', target='dev',
            commit='abc123', basis='allow merge dev', result='succeeded')) + '\n')
        report = self.tool('report')
        self.assertEqual(report.returncode, 0, report.stderr)
        self.assertIn('- merge dev abc123：succeeded；依據：allow merge dev', report.stdout)

    def test_now_prints_microseconds_and_a_time_zone(self):
        printed = self.tool('now').stdout.strip()
        self.assertRegex(printed, r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}[+-]\d\d:\d\d$')

    def test_a_sub_second_action_records_with_now(self):
        self.other_sessions(('kela', 'active'))
        with self.subTest('same repo'):
            result = self.install_flow()
            self.assertEqual(result.returncode, 0, result.stderr)
        with self.subTest('across repos'):
            result = self.install_flow(*self.cross)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.entries()), 2)

    def test_notice_order_is_still_checked_against_now(self):
        self.other_sessions(('kela', 'active'))
        first = self.tool('notice', '--text', 'first').stdout.strip()
        between = self.tool('now').stdout.strip()
        second = self.tool('notice', '--text', 'second').stdout.strip()
        late = self.tool('now').stdout.strip()
        for label, started, before, after, reason in (
                ('before-notice after the start', between, second, second,
                 'later than --started'),
                ('after-notice before the start', late, first, second, 'is not later than --started'),
                ('after-notice not after before-notice', between, first, first,
                 'is not later than before notice')):
            with self.subTest(label):
                result = self.record_install(started, before, after)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
        self.assertFalse(self.records_file.exists())


class NonGitControllerTests(NoticeCase):
    """A controller folder outside Git (#854): its own .lat holds the session record and the
    project layer, as lat-session's shared_lat_dir has it; nothing that needs Git can allow."""
    def setUp(self):
        super().setUp()
        # Without Git, as lat-session activates it: an empty `.git` folder Git cannot read.
        shutil.rmtree(self.repo / '.git')
        (self.repo / '.git').mkdir()
        self.other = self.root / 'other'
        self.other.mkdir()
        git(self.other, 'init', '-q', '-b', 'dev')
        git(self.other, 'commit', '-q', '--allow-empty', '-m', 'first')
        self.records_file = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'

    def tool(self, *args, **kwargs):
        return self.run_tool(*args, path=f'{self.bin}:{os.environ["PATH"]}', **kwargs)

    def allow_everything(self, path):
        self.write(path, '[actions.appearance]\nallow = true\n' + ''.join(
            f'[actions.{action}]\nallow = true\nbranches = ["dev", "main"]\n'
            'target = "t"\nrollback = "r"\n'
            for action in ('merge', 'push', 'deploy-test', 'deploy-prod', 'install-host')))

    def test_merge_push_deploy_and_install_host_always_ask_outside_git(self):
        for path in (self.global_file, self.project_file):
            self.allow_everything(path)
        self.assertEqual(self.check('appearance')['verdict'], 'allow')  # the layers are valid
        for action, extra in (('merge', ['--branch', 'dev']),
                              ('merge', ['--branch', 'dev', '--commit', 'HEAD']),
                              ('push', ['--branch', 'main', '--commit', 'HEAD']),
                              ('deploy-test', []), ('deploy-prod', ['--commit', 'HEAD']),
                              ('install-host', [])):
            with self.subTest(action=action, extra=extra):
                verdict = self.check(action, *extra)
                self.assertEqual(verdict['verdict'], 'ask')
                self.assertEqual(verdict['reason_kinds'], ['always-ask'])
                self.assertIn(f'{self.repo} is not in a Git repository', verdict['reasons'][0])
        with self.subTest('do runs nothing'):
            marker = self.root / 'ran'
            result = self.tool('do', '--action', 'merge', '--branch', 'dev', '--commit',
                               'abc1234', '--', 'touch', str(marker))
            self.assertEqual(result.returncode, 1, result.stdout)
            self.assertIn('not in a Git repository', result.stderr)
            self.assertFalse(marker.exists())

    def test_the_project_layer_is_the_folders_own_and_show_says_git_is_missing(self):
        self.write(self.global_file, '[actions.appearance]\nallow = true\n')
        self.write(self.project_file, '[actions.appearance]\nallow = false\nsource = "P-1"\n')
        verdict = self.check('appearance')
        self.assertEqual(verdict['reason_kinds'], ['allow-false'])
        self.assertIn('from project (source P-1)', verdict['reasons'][0])
        out = self.run_tool('show').stdout
        self.assertIn(f'  project: {self.project_file} (in effect)', out)
        self.assertIn('Not in a Git repository: merge, push, deploy-test, deploy-prod, '
                      'install-host always ask here.', out)
        self.write(self.project_file, '[actions.appearance]\nallow = true\nsource = "P-2"\n')
        self.assertEqual(self.check('appearance')['verdict'], 'allow')

    def test_record_report_and_notice_use_the_folders_own_lat(self):
        conditions = ('--self-reported', 'y', '--clear-expected', 'y', '--single-ticket', 'y',
                      '--restores-stated', 'y', '--no-existing-guard', 'y')
        result = self.tool('record', '--kind', 'bug-intake', '--issue', '#9', '--source', 's',
                           *conditions)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.records_file.read_text())['kind'], 'bug-intake')
        self.assertEqual(self.tool('report').returncode, 0)
        self.other_sessions(('kela', 'active'))
        sent = self.tool('notice', '--text', self.TEXT)
        self.assertEqual(sent.returncode, 0, sent.stderr)
        self.assertEqual(self.sent()[0][:1], ['@kela'])

    def test_a_controller_outside_git_records_an_action_in_a_repo(self):
        self.write(self.repo / '.lat' / 'decisions' / 'D-1.md',
                   '# Q\n- status: answered\n\n'
                   + ANSWER.format(time='2026-10-25T00:30:34+08:00', id='D-1'))
        cross = ('--workspace', str(self.other), '--controller-workspace', str(self.repo))
        result = self.tool('record', '--kind', 'manual', '--action', 'merge', '--branch', 'dev',
                           '--commit', 'abc1234', '--question', 'D-1', '--result', 'succeeded',
                           *cross)
        self.assertEqual(result.returncode, 0, result.stderr)
        [entry] = [json.loads(line) for line in self.records_file.read_text().splitlines()]
        self.assertEqual(entry['action_repo'], str(self.other))
        self.assertFalse((self.other / '.lat' / 'preauth-records').exists())
        with self.subTest('a deploy is still recorded only in a repository'):
            result = self.tool('record', '--kind', 'manual', '--action', 'deploy-test',
                               '--commit', 'abc1234', '--question', 'D-1', '--result',
                               'succeeded')
            self.assertEqual(result.returncode, 1, result.stdout)
            self.assertIn('the deploy history names the deployed commit', result.stderr)

    def test_a_subfolder_is_not_guessed_and_a_broken_repo_is_not_a_plain_folder(self):
        sub = self.repo / 'sub'
        sub.mkdir()
        result = self.tool('report', '--workspace', str(sub))
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(f'use {self.repo} itself', result.stderr)
        (self.repo / '.git').rmdir()
        result = self.tool('report', '--workspace', str(sub))
        self.assertIn(f'no session record {sub / ".lat" / "sessions"}', result.stderr)
        (self.repo / '.git').mkdir()
        broken = self.root / 'broken'
        (broken / 'sub' / '.lat').mkdir(parents=True)
        (broken / '.git').write_text('gitdir: /nonexistent/for-854\n')
        self.write(self.global_file, '[actions.appearance]\nallow = true\n')
        self.write(broken / 'sub' / '.lat' / 'preauth.toml', '[actions.appearance]\nallow = true\n')
        verdict = self.check('appearance', '--workspace', str(broken / 'sub'))
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertEqual(verdict['reason_kinds'], ['error'])
        self.assertIn(f'inside {broken}, which has a .git that Git could not read',
                      verdict['reasons'][0])
        result = self.tool('report', '--workspace', str(broken / 'sub'))
        self.assertIn('Git could not read', result.stderr)
        with self.subTest('a linked worktree Git cannot read'):
            self.write(broken / 'sub' / '.git', 'gitdir: /nonexistent/for-854/wt\n')
            verdict = self.check('appearance', '--workspace', str(broken / 'sub'))
            self.assertEqual(verdict['reason_kinds'], ['error'])
            self.assertIn('has a .git file but Git could not read it', verdict['reasons'][0])
        with self.subTest('no .git at all is a plain folder too'):
            shutil.rmtree(self.repo / '.git')
            self.assertEqual(self.tool('report').returncode, 0)


class InstallHostGateTests(PreauthCase):
    """install-host counts only the full suites inside the skill folders the installer would
    install, judged by the installer's own code, so both give the same answer."""
    SKILL = 'skills/local/alpha'
    SKILL_SUITES = [{'command': 'uv run pytest', 'cwd': 'skills/local/alpha'},
                    {'command': 'bun test', 'cwd': 'board'}]

    def setUp(self):
        super().setUp()
        self.write(self.repo / self.SKILL / 'SKILL.md', '---\nname: alpha\ndescription: x\n---\n')
        self.write(self.repo / 'skills/matt/beta/SKILL.md', '---\nname: beta\ndescription: x\n---\n')
        self.write(self.repo / 'board/app.js', 'app\n')
        self.write(self.repo / 'scripts/install-skills.py', INSTALLER.read_text())
        self.write(self.repo / 'skills/local/three-tier-testing/scripts/suite-gate.py',
                   SUITE_GATE.read_text())
        self.write(self.repo / '.gitignore', '.lat/\n__pycache__/\n')
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': self.SKILL_SUITES}))
        git(self.repo, 'add', '-A')
        git(self.repo, 'commit', '-q', '-m', 'skills')
        self.write(self.global_file, '[actions.install-host]\nallow = true\n')
        self.session()
        bunx = self.root / 'bin' / 'bunx'
        # Installs each chosen skill into the fake home the way the skills tool does, so the
        # installer's after-install check passes: args are skills add <snapshot> --skill ...
        self.write(bunx, '#!/bin/sh\nsnapshot=$3\nshift 4\nfor name; do\n'
                         '  [ "$name" = --global ] && break\n'
                         '  mkdir -p "$HOME/.agents/skills" "$HOME/.claude/skills" "$HOME/.gemini/config/skills"\n'
                         '  cp -r "$snapshot"/skills/*/"$name" "$HOME/.agents/skills/"\n'
                         '  ln -s "$HOME/.agents/skills/$name" "$HOME/.claude/skills/$name"\n'
                         '  ln -s "$HOME/.agents/skills/$name" "$HOME/.gemini/config/skills/$name"\n'
                         'done\n')
        bunx.chmod(0o755)

    def folder_record(self, suite, passed=True):
        """A gate record of suite run on the repo's HEAD content, as the gate writes it."""
        gate = load_suite_gate()
        tree = gate.content_tree(self.repo, commit=git(self.repo, 'rev-parse', 'HEAD'))
        self.gate_state.mkdir(exist_ok=True)
        with open(self.gate_state / 'ledger.jsonl', 'a') as ledger:
            ledger.write(json.dumps({'fingerprint': 'f' + tree, 'tree': tree,
                                     'command': suite['command'], 'rel_cwd': suite['cwd'],
                                     'reusable': passed, 'content_changed': False}) + '\n')

    def install(self):
        home = Path(tempfile.mkdtemp(dir=self.root, prefix='home-'))
        environment = dict(GIT_ENV, SUITE_GATE_STATE_DIR=str(self.gate_state), HOME=str(home),
                           PATH=f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}")
        environment.pop('CLAUDE_CONFIG_DIR', None)
        return subprocess.run([sys.executable, str(self.repo / 'scripts/install-skills.py')],
                              cwd=self.repo, env=environment, capture_output=True, text=True,
                              timeout=60)

    def test_a_board_suite_without_a_pass_does_not_ask(self):
        self.folder_record(self.SKILL_SUITES[0])
        verdict = self.check('install-host')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        head = git(self.repo, 'rev-parse', 'HEAD')
        self.assertIn(f'every full suite in the 2 skill folders passed for {head[:12]}',
                      verdict['basis'])
        self.assertEqual(self.install().returncode, 0)
        with self.subTest('a main push still needs every registered suite'):
            git(self.repo, "branch", "-q", "main")
            self.write(self.global_file, self.global_file.read_text() +
                       '[actions.push]\nallow = true\nbranches = ["main"]\n')
            self.assertIn(f'no passing full-suite record for {head[:12]}: bun test (in board)',
                          self.check('push', '--branch', 'main')['reasons'])

    def test_a_skill_suite_without_a_pass_asks_and_names_it(self):
        head = git(self.repo, 'rev-parse', 'HEAD')
        for passed, why in ((None, 'no run of this content'),
                            (False, 'the latest run of this content failed')):
            with self.subTest(why=why):
                if passed is not None:
                    self.folder_record(self.SKILL_SUITES[0], passed=passed)
                self.folder_record(self.SKILL_SUITES[1])
                self.assertEqual(self.check('install-host')['reasons'], [
                    f'no passing full-suite record for {head[:12]}: uv run pytest '
                    f'(in {self.SKILL}; skill folder {self.SKILL}: {why})'])
                result = self.install()
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f'  alpha: {self.SKILL}: uv run pytest ({why})', result.stderr)

    def test_changes_outside_the_skill_folders_keep_the_pass(self):
        self.folder_record(self.SKILL_SUITES[0])
        self.commit('board change', 'board/app.js')
        self.assertEqual(self.check('install-host')['verdict'], 'allow')
        self.assertEqual(self.install().returncode, 0)
        changed = self.commit('skill change', f'{self.SKILL}/notes.md')
        self.assertIn(f'no passing full-suite record for {changed[:12]}: uv run pytest',
                      self.check('install-host')['reasons'][0])
        self.assertEqual(self.install().returncode, 1)


class PushTests(PreauthCase):
    """Push: listed branch, every full suite passed, unpushed commits only of tickets on a
    ledger of this repo."""

    def setUp(self):
        super().setUp()
        remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(remote))
        git(self.repo, 'remote', 'add', 'origin', str(remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        git(self.repo, 'switch', '-q', '-c', 'main')
        git(self.repo, 'push', '-q', 'origin', 'main')
        self.write(self.global_file,
                   '[actions.push]\nallow = true\nbranches = ["dev", "main"]\n')
        self.session(tickets=('313', 'ouob-tw/LoopAgentTeams-work#314'))

    def test_only_main_needs_the_full_suite_gate(self):
        sha = self.commit('feat(lat): one (#313)')
        with self.subTest('main without any record asks and names each missing suite'):
            missing = f'no passing full-suite record for {sha[:12]}: '
            self.assertEqual(self.check('push', '--branch', 'main')['reasons'], [
                missing + 'uv run pytest (in .)', missing + 'bun test (in web)'])
        git(self.repo, 'switch', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--ff-only', 'main')
        with self.subTest('dev without any record allows and shows no suite basis'):
            result = self.check('push', '--branch', 'dev')
            self.assertEqual(result['verdict'], 'allow', result['reasons'])
            self.assertFalse(any('full suite' in line for line in result['basis']))
            self.assertTrue(any('references a ticket on a LAT ledger' in line
                                for line in result['basis']))
        with self.subTest('dev still asks for a ticket-less commit'):
            self.commit('chore: no ticket', 'c.txt')
            reasons = self.check('push', '--branch', 'dev')['reasons']
            self.assertEqual(len(reasons), 1, reasons)
            self.assertIn('(no ticket)', reasons[0])
        with self.subTest('dev still asks when it is not in branches'):
            self.write(self.global_file, '[actions.push]\nallow = true\nbranches = ["main"]\n')
            self.assertIn('branch `dev` is not in',
                          ' '.join(self.check('push', '--branch', 'dev')['reasons']))

    def test_listed_branch_passing_gate_and_round_commits_allow(self):
        self.commit('feat(lat): gate check (#313)')
        sha = self.commit('fix(lat): edge (ouob-tw/LoopAgentTeams-work#314)', 'c.txt')
        self.gate_record()
        result = self.run_tool('check', '--action', 'push', '--branch', 'main')
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn('allow push main — basis: ', result.stdout)
        self.assertEqual(len(result.stdout.splitlines()), 1)
        self.assertNotIn('next_steps', self.check('push', '--branch', 'main'))
        self.assertIn(f'every unpushed commit of {sha[:12]} references a ticket on a LAT '
                      'ledger of this repo', result.stdout)
        self.assertIn(f'every registered full suite passed for {sha[:12]}', result.stdout)

    def test_missing_failed_or_stale_gate_records_ask_and_name_the_suite(self):
        first = self.commit('feat(lat): one (#313)')
        missing = f'no passing full-suite record for {first[:12]}: '
        with self.subTest('no record'):
            self.assertEqual(self.check('push', '--branch', 'main')['reasons'], [
                missing + 'uv run pytest (in .)', missing + 'bun test (in web)'])
        with self.subTest('one suite missing'):
            self.gate_record(suites=SUITES[:1])
            self.assertEqual(self.check('push', '--branch', 'main')['reasons'],
                             [missing + 'bun test (in web)'])
        with self.subTest('only a failed record'):
            self.gate_record(suites=SUITES[1:], passed=False)
            self.assertEqual(self.check('push', '--branch', 'main')['reasons'],
                             [missing + 'bun test (in web)'])
        with self.subTest('content changed after the records'):
            self.gate_record(suites=SUITES[1:])
            self.assertEqual(self.check('push', '--branch', 'main')['verdict'], 'allow')
            second = self.commit('feat(lat): two (#313)', 'c.txt')
            self.assertEqual(len(self.check('push', '--branch', 'main')['reasons']), 2)
            self.assertIn(f'no passing full-suite record for {second[:12]}: uv run pytest',
                          self.check('push', '--branch', 'main')['reasons'][0])

    def test_a_scoped_suite_pass_counts_for_a_push_until_its_paths_change(self):
        suites = [{'command': 'bun test', 'cwd': 'web', 'depends_on': []}]
        (self.repo / 'web').mkdir()
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': suites}))
        git(self.repo, 'add', '.suite-gate.json')
        self.commit('feat(web): scoped (#313)', 'web/a.txt')
        self.gate_record(suites=suites)
        self.commit('docs: elsewhere (#313)', 'c.txt')
        self.assertEqual(self.check('push', '--branch', 'main')['verdict'], 'allow')
        web = self.commit('fix(web): change (#313)', 'web/a.txt')
        self.assertEqual(self.check('push', '--branch', 'main')['reasons'],
                         [f'no passing full-suite record for {web[:12]}: bun test (in web)'])

    def test_commits_outside_the_round_ask_and_are_listed(self):
        own = self.commit('feat(lat): mine (#313)')
        bare = self.commit('chore: tidy', 'c.txt')
        other = self.commit('feat: theirs (#999)', 'd.txt')
        mixed = self.commit('fix: both #313 and other/repo#42', 'e.txt')
        self.gate_record()
        reasons = self.check('push', '--branch', 'main')['reasons']
        self.assertEqual(len(reasons), 1, reasons)
        self.assertTrue(reasons[0].startswith(
            'unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: '),
            reasons[0])
        self.assertIn(f'{bare[:12]} "chore: tidy" (no ticket)', reasons[0])
        self.assertIn(f'{other[:12]} "feat: theirs (#999)" (#999)', reasons[0])
        self.assertIn(f'{mixed[:12]} "fix: both #313 and other/repo#42" (other/repo#42)',
                      reasons[0])
        self.assertNotIn(own[:12], reasons[0])

    def test_same_number_in_another_repo_is_not_a_round_ticket(self):
        self.session(tickets=('ouob-tw/LoopAgentTeams-work#313', '314'))
        own = self.commit('feat: mine (ouob-tw/LoopAgentTeams-work#313)')
        bare = self.commit('feat: bare (#313)', 'c.txt')
        other = self.commit('feat: theirs (someone/else#313)', 'd.txt')
        loose = self.commit('feat: theirs too (someone/else#314)', 'e.txt')
        self.gate_record()
        reasons = self.check('push', '--branch', 'main')['reasons']
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(f'{other[:12]} "feat: theirs (someone/else#313)" (someone/else#313)',
                      reasons[0])
        self.assertIn(f'{loose[:12]} "feat: theirs too (someone/else#314)" '
                      '(someone/else#314)', reasons[0])
        self.assertNotIn(own[:12], reasons[0])
        self.assertNotIn(bare[:12], reasons[0])

    def test_a_bare_ledger_number_takes_the_own_tracker_beside_another_repos_row(self):
        self.session(tickets=('370', 'ouob-tw/bw-broker-work#7'))
        own = self.commit('fix: mine (ouob-tw/LoopAgentTeams-work#370)')
        other = self.commit('fix: theirs (ouob-tw/other-repo#370)', 'c.txt')
        self.gate_record()
        tracker = self.repo / 'docs/agents/issue-tracker.md'
        prs = ('- **Read a PR**: `gh pr view <number> -R ouob-tw/LoopAgentTeams --comments`\n'
               '- **Close**: `gh pr close`, each with `-R ouob-tw/LoopAgentTeams`.\n')
        cases = {'tracker doc names the repo':
                 'Use `gh` and **always pass `-R ouob-tw/other-repo`**.\n'
                 '- **Read**: `gh issue view <number> -R ouob-tw/LoopAgentTeams-work --json x`\n'
                 '- **Close**: `gh issue close <n> -R ouob-tw/loopagentteams-work`\n' + prs,
                 'no tracker doc': None,
                 'tracker doc has no gh issue -R':
                 '**always pass `-R ouob-tw/LoopAgentTeams-work`**\n' + prs,
                 'tracker doc names two repos': '`gh issue view 1 -R ouob-tw/LoopAgentTeams-work`\n'
                 '`gh issue list -R a/b`\n'}
        for case, text in cases.items():
            with self.subTest(case):
                if text is None:
                    tracker.unlink(missing_ok=True)
                else:
                    self.write(tracker, text)
                reasons = self.check('push', '--branch', 'main')['reasons']
                self.assertEqual(len(reasons), 1, reasons)
                self.assertIn(f'{other[:12]} "fix: theirs (ouob-tw/other-repo#370)"', reasons[0])
                if case == 'tracker doc names the repo':
                    self.assertNotIn(own[:12], reasons[0])
                else:  # the own tracker is unknown, so nothing loosens
                    self.assertIn(f'{own[:12]} "fix: mine (ouob-tw/LoopAgentTeams-work#370)"',
                                  reasons[0])

    def merge(self, branch, *message):
        git(self.repo, 'merge', '-q', '--no-ff', '--no-edit', branch, *message)
        return git(self.repo, 'rev-parse', 'HEAD')

    def side(self, message, *, pushed):
        """A commit on branch `side` off main, then back on main."""
        git(self.repo, 'switch', '-q', '-c', 'side')
        sha = self.commit(message, 'side.txt')
        if pushed:
            git(self.repo, 'push', '-q', 'origin', 'side')
        git(self.repo, 'switch', '-q', 'main')
        return sha

    def test_a_ticketless_sync_merge_of_checked_parents_allows(self):
        self.side('chore: on the remote already', pushed=True)
        self.commit('feat(lat): mine (#313)')
        self.merge('side')
        self.gate_record()
        result = self.check('push', '--branch', 'main')
        self.assertEqual(result['verdict'], 'allow', result['reasons'])

    def test_a_merge_with_an_unchecked_or_no_unpushed_parent_is_still_listed(self):
        with self.subTest('the merged-in branch is neither on the remote nor checked'):
            outside = self.side('chore: unchecked', pushed=False)
            self.commit('feat(lat): mine (#313)')
            merge = self.merge('side')
            self.gate_record()
            reasons = self.check('push', '--branch', 'main')['reasons']
            self.assertEqual(len(reasons), 1, reasons)
            self.assertIn(f'{outside[:12]} "chore: unchecked" (no ticket)', reasons[0])
            self.assertIn(f'{merge[:12]} "Merge branch \'side\'" (no ticket)', reasons[0])
        git(self.repo, 'reset', '-q', '--hard', 'origin/main')
        git(self.repo, 'branch', '-q', '-D', 'side')
        with self.subTest('both parents are already on the remote'):
            self.side('chore: on the remote already', pushed=True)
            merge = self.merge('side')
            self.gate_record()
            reasons = self.check('push', '--branch', 'main')['reasons']
            self.assertEqual(len(reasons), 1, reasons)
            self.assertIn(f'{merge[:12]} "Merge branch \'side\'" (no ticket)', reasons[0])

    def test_a_merge_naming_another_ticket_is_listed_with_it(self):
        self.side('chore: on the remote already', pushed=True)
        self.commit('feat(lat): mine (#313)')
        merge = self.merge('side', '-m', 'merge: sync for #999')
        self.gate_record()
        reasons = self.check('push', '--branch', 'main')['reasons']
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(f'{merge[:12]} "merge: sync for #999" (#999)', reasons[0])

    def test_commits_the_remote_has_are_not_listed(self):
        self.commit('chore: no ticket but pushed')
        git(self.repo, 'push', '-q', 'origin', 'main')
        self.commit('feat(lat): mine (#313)', 'c.txt')
        self.gate_record()
        self.assertEqual(self.check('push', '--branch', 'main')['verdict'], 'allow')

    def test_without_an_active_round_ledger_the_repo_ledgers_decide(self):
        self.commit('feat(lat): mine (#313)')
        self.gate_record()
        self.session(status='ended')
        result = self.check('push', '--branch', 'main')
        self.assertEqual(result['verdict'], 'allow', result['reasons'])
        self.assertIn('#313 on round.json', ' '.join(result['basis']))
        with self.subTest('a ticket on no ledger still asks'):
            self.commit('feat: nowhere (#999)', 'c.txt')
            self.gate_record()
            reasons = self.check('push', '--branch', 'main')['reasons']
            self.assertEqual(len(reasons), 1, reasons)
            self.assertIn('a ticket on no LAT ledger in this repo', reasons[0])

    def test_unresolvable_version_and_missing_registry_ask(self):
        self.assertIn('cannot resolve the version to push (`nope`)',
                      self.check('push', '--branch', 'main', '--commit', 'nope')['reasons'])
        with self.subTest('non-object gate record lines are skipped'):
            self.commit('feat(lat): mine (#313)')
            self.gate_state.mkdir(exist_ok=True)
            (self.gate_state / 'ledger.jsonl').write_text('null\n[1]\n')
            self.assertEqual(len(self.check('push', '--branch', 'main')['reasons']), 2)
            self.gate_record()
            self.assertEqual(self.check('push', '--branch', 'main')['verdict'], 'allow')
        (self.repo / '.suite-gate.json').unlink()
        self.assertIn('full-suite gate check failed: full_suites must list',
                      ' '.join(self.check('push', '--branch', 'main')['reasons']))


ANSWER = ('## 答覆（r1，面板，{time}）\n\n- 題目：{id} r1\n- 答覆：A. 可以\n'
          '- 來源：面板，/x/panel-journal.jsonl 第 3 行，time {time}\n')


class WriteCase(PreauthCase):
    def setUp(self):
        super().setUp()
        self.session()
        self.decisions = self.repo / '.lat' / 'decisions'

    def decision(self, identifier, grants=(), *, status='answered', answer=True):
        text = f'# Q\n- version: r1\n- status: {status}\n- session: {SESSION}\n'
        text += '\n## 問題與選項\n'
        text += '- grant: global push allow=true branches=dev\n'  # outside the approved scope
        if answer:
            text += '\n' + ANSWER.format(time='2026-10-25T00:30:34+08:00', id=identifier)
        text += '\n## 核准範圍（主控判斷）\n使用者同意。\n' + ''.join(f'{g}\n' for g in grants)
        self.write(self.decisions / f'{identifier}.md', text)

    def grant(self, *args):
        return self.run_tool('grant', *args)

    def records(self):
        path = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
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

    def test_quoted_keys_and_a_missing_final_newline_are_edited_in_place(self):
        self.write(self.project_file, '[ actions."push" ]\n"allow" = false\nbranches = ["dev"]')
        self.decision('D-8', ['- grant: project push allow=true'])
        result = self.grant('--layer', 'project', '--action', 'push', '--allow', 'true',
                            '--source', 'D-8')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.project_file.read_text(), '[ actions."push" ]\nallow = true\n'
                         'branches = ["dev"]\nsource = "D-8"\n')

    def test_grant_that_cannot_be_logged_is_undone(self):
        self.write(self.project_file, '# mine\n[actions.push]\nallow = false\n')
        before = self.project_file.read_bytes()
        self.write(self.repo / '.lat' / 'preauth-records', 'not a directory')
        self.decision('D-9', ['- grant: project push allow=true'])
        result = self.grant('--layer', 'project', '--action', 'push', '--allow', 'true',
                            '--source', 'D-9')
        self.assertEqual(result.returncode, 2)
        self.assertIn('was restored', result.stderr)
        self.assertEqual(self.project_file.read_bytes(), before)
        self.decision('D-9', ['- grant: global push allow=true'])
        result = self.grant('--layer', 'global', '--action', 'push', '--allow', 'true',
                            '--source', 'D-9')
        self.assertIn('was restored', result.stderr)
        self.assertFalse(self.global_file.exists())

    def test_grant_waits_for_deactivate_and_then_refuses(self):
        self.decision('D-10', ['- grant: project merge allow=true'])
        lock = self.repo / '.lat' / 'watch' / f'{SESSION}.lock'
        lock.parent.mkdir(parents=True)
        with lock.open('a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            process = self.run_tool('grant', '--layer', 'project', '--action', 'merge',
                                    '--allow', 'true', '--source', 'D-10', wait=False)
            self.addCleanup(process.kill)
            with self.assertRaises(subprocess.TimeoutExpired):
                process.wait(timeout=1)
            record = json.loads((self.sessions / f'{SESSION}.json').read_text())
            self.write(self.sessions / f'{SESSION}.json', json.dumps(dict(record, status='ended')))
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 1)
        self.assertIn('only an active round can write', stderr)
        self.assertEqual(json.loads((self.sessions / f'{SESSION}.json').read_text())['status'],
                         'ended')
        self.assertFalse(self.project_file.exists())

    def test_broken_file_is_refused_not_rewritten(self):
        self.write(self.global_file, '[actions.merge\n')
        self.decision('D-5', ['- grant: global merge allow=true'])
        result = self.grant('--layer', 'global', '--action', 'merge', '--allow', 'true',
                            '--source', 'D-5')
        self.assertEqual(result.returncode, 1)
        self.assertIn('not readable TOML', result.stderr)
        self.assertEqual(self.global_file.read_text(), '[actions.merge\n')

    def test_grant_needs_an_active_round_and_a_real_action(self):
        self.decision('D-7', ['- grant: project spend allow=true'])
        self.assertIn('not a pre-authorizable action',
                      self.grant('--layer', 'project', '--action', 'spend', '--allow', 'true',
                                 '--source', 'D-7').stderr)
        self.session(status='ended')
        self.decision('D-7', ['- grant: project merge allow=true'])
        result = self.grant('--layer', 'project', '--action', 'merge', '--allow', 'true',
                            '--source', 'D-7')
        self.assertEqual(result.returncode, 1)
        self.assertIn('only an active round can write', result.stderr)
        self.assertFalse(self.project_file.exists())


class RecordTests(WriteCase):
    def setUp(self):
        super().setUp()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.events = self.root / 'events.json'
        self.agents = self.root / 'agents.json'
        self.agents.write_text('[]')
        hcom = self.bin / 'hcom'
        hcom.write_text(f'#!{sys.executable}\n' + (
            'import json, sys\n'
            f'if sys.argv[1] == "list": print(open({str(self.agents)!r}).read()); sys.exit()\n'
            'wanted = int(sys.argv[sys.argv.index("--sql") + 1].split("=")[1])\n'
            f'for event in json.load(open({str(self.events)!r})):\n'
            '    if event["id"] == wanted: print(json.dumps(event))\n'))
        hcom.chmod(0o755)

    def notice(self, identifier, ts, *, sender='orch', mentions=('zono',), delivered=None):
        return dict(id=identifier, type='message', ts=ts, data=dict(
            sender=sender, **{'from': sender}, mentions=list(mentions),
            delivered_to=list(delivered if delivered is not None else mentions),
            scope='mentions' if mentions else 'broadcast'))

    def record(self, *args):
        return self.run_tool('record', *args, path=f'{self.bin}:{os.environ["PATH"]}')

    def deploy(self, before=1, after=2, started='2026-10-25T10:05:00+00:00', result='succeeded'):
        return self.record('--action', 'install-host', '--commit', 'abc123', '--basis',
                           'allow install-host — basis: allow=true from global', '--result',
                           result, '--started', started, '--notice-before', str(before),
                           '--notice-after', str(after))

    def test_deploy_notices_are_checked(self):
        good = [self.notice(1, '2026-10-25T10:00:00+00:00'),
                self.notice(2, '2026-10-25T10:10:00+00:00')]
        for label, events, kwargs, reason in (
                ('missing notice', good[:1], {}, 'after notice #2 not found'),
                ('broadcast', [good[0], self.notice(2, '2026-10-25T10:10:00+00:00',
                                                    mentions=())], {}, 'is a broadcast'),
                ('delivered to no one', [self.notice(1, '2026-10-25T10:00:00+00:00',
                                                     delivered=[]), good[1]], {},
                 'before notice #1 reached no one (delivered_to is empty)'),
                ('reversed', [self.notice(1, '2026-10-25T10:10:00+00:00'),
                              self.notice(2, '2026-10-25T10:00:00+00:00')], {},
                 'later than --started'),
                ('after before before', good, dict(before=2, after=1),
                 'is not later than before notice'),
                ('both before the start', [good[0], self.notice(2, '2026-10-25T10:01:00+00:00')],
                 {}, 'is not later than --started'),
                ('someone else sent it', [self.notice(1, '2026-10-25T10:00:00+00:00',
                                                      sender='zono'), good[1]], {},
                 'not this controller orch')):
            with self.subTest(label):
                self.events.write_text(json.dumps(events))
                result = self.deploy(**kwargs)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertEqual(self.records(), [])
        with self.subTest('no notices at all'):
            result = self.record('--action', 'deploy-test', '--commit', 'abc', '--basis', 'x',
                                 '--result', 'succeeded')
            self.assertIn('needs --notice-before, --notice-after and --started', result.stderr)

    def none_ids(self, *rows, sender='orch', round_number=1, recorded=()):
        """Write the no-one-to-notify log `notice` keeps; rows are (id, time)."""
        self.write(self.repo / '.lat' / 'preauth-records' /
                   f'{SESSION}-r{round_number}-no-recipient.jsonl',
                   ''.join(json.dumps(dict(id=name, sender=sender, recorded=list(recorded), not_live=list(recorded),
                                   self_names=[], at=at)) + '\n'
                           for name, at in rows))

    def test_no_one_to_notify_ids_stand_in_for_notices_and_show_in_the_report(self):
        self.none_ids(('none-1', '2026-10-25T10:00:00.123456+00:00'),
                      ('none-2', '2026-10-25T10:10:00.123456+00:00'))
        result = self.record('--action', 'install-host', '--commit', 'abc123', '--basis',
                             'allow install-host', '--result', 'succeeded', '--started',
                             '2026-10-25T10:05:00+00:00', '--notice-before', 'none-1',
                             '--notice-after', 'none-2')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(e['notice_before'], e['notice_after']) for e in self.records()],
                         [('none-1', 'none-2')])
        self.assertIn('通知 無人可通知（none-1，未發訊息） → 無人可通知（none-2，未發訊息）',
                      self.run_tool('report').stdout)

    def test_no_one_to_notify_ids_are_checked(self):
        self.none_ids(('none-1', '2026-10-25T10:00:00+00:00'),
                      ('none-2', '2026-10-25T10:10:00+00:00'))
        self.events.write_text(json.dumps([self.notice(1, '2026-10-25T10:00:00+00:00')]))
        for label, before, after, reason in (
                ('never issued', 'none-1', 'none-9', 'none-9 was not issued by `notice`'),
                ('order still applies', 'none-2', 'none-1', 'is later than --started'),
                ('malformed', 'none-x', 'none-2', 'neither an HCOM event ID'),
                ('mixed with an event, order still applies', '1', 'none-1',
                 'after notice none-1 (2026-10-25T10:00:00+00:00) is not later')):
            with self.subTest(label):
                result = self.deploy(before=before, after=after)
                self.assertEqual(result.returncode, 2 if label == 'malformed' else 1,
                                 result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertEqual(self.records(), [])
        with self.subTest('another controller\'s id'):
            self.none_ids(('none-1', '2026-10-25T10:00:00+00:00'), sender='zono')
            result = self.deploy(before='none-1', after='none-2')
            self.assertEqual(result.returncode, 1)
            self.assertIn('before notice none-1 was not issued', result.stderr)
        with self.subTest('a log whose controllers were not all offline'):
            self.write(self.repo / '.lat' / 'preauth-records' /
                       f'{SESSION}-r1-no-recipient.jsonl',
                       json.dumps(dict(id='none-1', sender='orch', recorded=['kela'],
                                       not_live=[], self_names=[],
                                       at='2026-10-25T10:00:00+00:00')) + '\n')
            result = self.deploy(before='none-1', after='none-2')
            self.assertEqual(result.returncode, 1)
            self.assertIn('was not issued by `notice`', result.stderr)
        with self.subTest('another round\'s log does not count'):
            self.none_ids(('none-1', '2026-10-25T10:00:00+00:00'), round_number=2)
            self.none_ids(round_number=1)
            result = self.deploy(before='none-1', after='none-2')
            self.assertEqual(result.returncode, 1)

    def test_a_real_before_notice_and_a_none_after_notice_can_mix(self):
        self.none_ids(('none-1', '2026-10-25T10:10:00+00:00'))
        self.events.write_text(json.dumps([self.notice(1, '2026-10-25T10:00:00+00:00')]))
        self.assertEqual(self.deploy(before=1, after='none-1').returncode, 0)

    def test_notice_order_uses_started_precision(self):
        cases = (
            # Whole seconds allow a before-notice within that second, but not the next.
            ('00', '00.4', '01.2', True),
            ('00', '01.2', '02', False),
            ('00', '00.4', '00.9', False),
            ('00', '00.4', '00.4', False),
            ('00', '00.4', '00.2', False),
            # Preserve the supplied fractional precision, including explicit zeroes.
            ('00.400', '00.4009', '00.401', True),
            ('00.400', '00.401', '01', False),
            ('00.400', '00.399', '00.4009', False),
            ('00.000', '00.001', '01', False),
            ('00.400000', '00.400001', '01', False),
        )
        for started, before, after, allowed in cases:
            with self.subTest(started=started, before=before, after=after):
                # Different offsets describe the same instant; compare real time.
                self.events.write_text(json.dumps([
                    self.notice(1, f'2026-10-25T04:00:{before}+00:00'),
                    self.notice(2, f'2026-10-25T12:00:{after}+08:00')]))
                count = len(self.records())
                result = self.deploy(started=f'2026-10-25T12:00:{started}+08:00')
                self.assertEqual(result.returncode, 0 if allowed else 1, result.stderr)
                self.assertEqual(len(self.records()), count + int(allowed))

    def test_tagged_controller_notices_carry_its_base_name(self):
        self.session(hcom_name='lat-fix-orch')
        self.agents.write_text(json.dumps([
            {'name': 'lat-fix-orch', 'base_name': 'orch', 'tag': 'lat-fix'},
            {'name': 'qa-zorch', 'base_name': 'zorch', 'tag': 'qa'}]))
        after = self.notice(2, '2026-10-25T10:10:00+00:00')
        for sender in ('zorch', 'rch', 'fix-orch', 'zono'):
            with self.subTest(sender=sender):
                self.events.write_text(json.dumps(
                    [self.notice(1, '2026-10-25T10:00:00+00:00', sender=sender), after]))
                result = self.deploy()
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f'sent by {sender}, not this controller lat-fix-orch', result.stderr)
                self.assertEqual(self.records(), [])
        self.events.write_text(json.dumps([self.notice(1, '2026-10-25T10:00:00+00:00'), after]))
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([entry['notice_before'] for entry in self.records()], [1])

    def test_failed_deploy_is_recorded_with_its_notices(self):
        self.events.write_text(json.dumps([self.notice(1, '2026-10-25T10:00:00+00:00'),
                                           self.notice(2, '2026-10-25T10:10:00+00:00')]))
        result = self.deploy(result='failed')
        self.assertEqual(result.returncode, 0, result.stderr)
        [entry] = self.records()
        self.assertEqual((entry['kind'], entry['action'], entry['result'], entry['notice_before'],
                          entry['notice_after']), ('auto', 'install-host', 'failed', 1, 2))

    def test_bug_intake_needs_its_five_conditions(self):
        result = self.record('--kind', 'bug-intake', '--issue', '#9', '--source', 'chat 12:00')
        self.assertIn('--self-reported', result.stderr)
        self.assertEqual(self.records(), [])

    def test_appearance_intake_reruns_the_check_and_shows_in_the_report(self):
        args = ('--kind', 'appearance-intake', '--issue', '#9', '--source', 'chat 12:00')
        self.write(self.project_file, '[actions.appearance]\nallow = false\n')
        result = self.record(*args)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('ask appearance', result.stderr)
        self.assertIn('ticket confirmation question', result.stderr)
        self.assertIn('--source', self.record(*args[:4]).stderr)
        self.assertEqual(self.records(), [])
        self.write(self.project_file, '[actions.appearance]\nallow = true\nsource = "P-7"\n')
        self.assertEqual(self.record(*args).returncode, 0)
        [entry] = self.records()
        self.assertEqual((entry['kind'], entry['issue']), ('appearance-intake', '#9'))
        out = self.run_tool('report').stdout
        self.assertIn('免確認開工\n- #9；原訊息：chat 12:00；外觀修改：allow appearance — basis: '
                      'allow=true from project (source P-7)', out)

    def test_bug_intake_without_a_no_existing_guard_writes_nothing(self):
        conditions = ('--kind', 'bug-intake', '--issue', '#9', '--source', 'chat 12:00',
                      '--self-reported', 'user typed it', '--clear-expected', 'says X should be Y',
                      '--single-ticket', 'one file', '--restores-stated', 'back to Y')
        for guard in ((), ('--no-existing-guard', ''), ('--no-existing-guard', '  ')):
            with self.subTest(guard):
                result = self.record(*conditions, *guard)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn('--no-existing-guard', result.stderr)
                self.assertEqual(self.records(), [])

    def test_report_still_reads_a_bug_intake_record_without_a_no_existing_guard(self):
        old = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
        self.write(old, json.dumps(dict(kind='bug-intake', issue='#8', source='chat 11:00',
                                        self_reported='s', clear_expected='c', single_ticket='o',
                                        restores_stated='r')) + '\n')
        result = self.run_tool('report')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('#8；原訊息：chat 11:00', result.stdout)
        self.assertNotIn('查過沒有既有保護', result.stdout)
        self.assertNotIn('None', result.stdout)

    def test_report_lists_only_this_round_in_three_groups(self):
        old = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
        self.write(old, json.dumps(dict(kind='auto', action='push', commit='OLDROUND',
                                        basis='b', result='succeeded')) + '\n')
        self.session(history=1)
        self.write(old.with_name(f'{SESSION}-r2.jsonl'), json.dumps(dict(  # as `do` writes it
            kind='auto', action='push', target='dev', commit='abc123', basis='allow push dev',
            result='succeeded')) + '\n')
        self.assertEqual(self.record('--kind', 'bug-intake', '--issue', '#9', '--source',
                                     'chat 12:00', '--self-reported', 'user typed it',
                                     '--clear-expected', 'says X should be Y', '--single-ticket',
                                     'one file', '--restores-stated', 'back to Y',
                                     '--no-existing-guard', 'tests/x.py, docs/y.md').returncode, 0)
        result = self.run_tool('report')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        self.assertIn(f'session {SESSION} 第 2 輪', out)
        self.assertNotIn('OLDROUND', out)
        auto, manual, bug, grants = out.split('### ')[1:]
        self.assertEqual(manual, '人工核准（合併、推送、部署）\n- 無\n\n')
        self.assertIn('依預先授權自動執行\n- push dev abc123：succeeded；依據：allow push dev', auto)
        self.assertIn('免確認開工\n- #9；原訊息：chat 12:00；本人回報：user typed it', bug)
        self.assertIn('查過沒有既有保護：tests/x.py, docs/y.md', bug)
        self.assertEqual(grants, '設定寫入\n- 無\n')
        self.assertNotIn('舊答覆', out)
        self.session(status='ended', history=1)
        self.assertIn('abc123', self.run_tool('report').stdout)


class DeployAffectedTests(WriteCase):
    """A deploy with a stated rollback method may stand on a passing post-merge affected
    summary covering every change since the last successful deploy to the same target."""
    TARGET = 'staging on :9000'

    def setUp(self):
        super().setUp()
        self.write(self.global_file, '[actions.deploy-test]\nallow = true\n'
                                     '[actions.deploy-prod]\nallow = true\n')
        self.settings(rollback='git revert, then deploy again')
        self.history_file = self.repo / '.lat' / 'deploy-history.jsonl'
        self.deployed = git(self.repo, 'rev-parse', 'HEAD')
        self.head = self.commit('after the deploy')
        bin_dir = self.root / 'bin'
        # record asks only `hcom list --json`; anything else is a wrong call.
        self.write(bin_dir / 'hcom', '#!/bin/sh\n[ "$1 $2" = "list --json" ] && { echo "[]"; '
                                     'exit 0; }\necho "unexpected hcom $*" >&2\nexit 1\n')
        (bin_dir / 'hcom').chmod(0o755)
        self.path = f'{bin_dir}:{os.environ["PATH"]}'

    def settings(self, rollback=None, target=TARGET):
        text = f'[actions.deploy-test]\ntarget = "{target}"\n'
        if rollback:
            text += f'rollback = "{rollback}"\n[actions.deploy-prod]\nrollback = "{rollback}"\n'
        self.write(self.project_file, text)

    def history(self, *rows, partial=()):
        """Rows are (action, commit, result) or (action, commit, result, target); `partial`
        holds the 1-based numbers of rows recorded with --partial."""
        self.write(self.history_file, ''.join(json.dumps(dict(
            at=f'2026-11-0{index}T10:00:00+00:00', action=row[0],
            target=row[3] if len(row) > 3 else (self.TARGET if row[0] == 'deploy-test' else None),
            commit=row[1], result=row[2], approval='preauth',
            **(dict(partial=True) if index in partial else {}))) + '\n'
            for index, row in enumerate(rows, 1)))

    def summary(self, base, ref='HEAD', passed=True):
        self.gate_state.mkdir(exist_ok=True)
        with open(self.gate_state / 'ledger.jsonl', 'a') as ledger:
            ledger.write(json.dumps({
                'kind': 'affected-summary', 'purpose': 'post-merge', 'run_id': 'a' * 32,
                'repo': str(self.repo), 'base': git(self.repo, 'rev-parse', base),
                'commit': git(self.repo, 'rev-parse', ref),
                'tree': git(self.repo, 'rev-parse', f'{ref}^{{tree}}'), 'passed': passed,
                'exit_code': 0 if passed else 1, 'reusable': False,
                'time': '2026-11-03T10:00:00+00:00'}) + '\n')

    def assert_full_suite(self, action, reason):
        verdict = self.check(action)
        self.assertEqual(verdict['verdict'], 'ask')
        joined = ' | '.join(verdict['reasons'])
        self.assertIn(reason, joined)
        self.assertIn('rollback is set, but the post-merge affected tests do not cover', joined)
        self.assertIn(f'no passing full-suite record for {self.head[:12]}', joined)
        self.assertEqual(set(verdict['reason_kinds']), {'condition'})

    def test_a_summary_covering_the_last_deploy_allows_without_the_full_suite(self):
        for action in ('deploy-test', 'deploy-prod'):
            with self.subTest(action=action):
                self.history((action, self.deployed, 'succeeded'))
                self.summary(self.deployed)
                verdict = self.check(action)
                self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
                self.assertIn('rollback="git revert, then deploy again" from project '
                              f'[actions.{action}]', verdict['basis'])
                self.assertIn(f'post-merge affected summary {"a" * 12} passed for '
                              f'{self.head[:12]} from base {self.deployed[:12]}, covering the '
                              f'last successful {action} {self.deployed[:12]}',
                              ' '.join(verdict['basis']))
                self.assertIn('next_steps', verdict)

    def test_the_output_says_whether_a_full_suite_is_needed(self):
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        with self.subTest('several tickets merged since the last deploy'):
            for index in range(3):
                self.head = self.commit(f'ticket {index}', f'ticket{index}.txt')
            self.summary(self.deployed)
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            self.assertIn(f'no full suite needed: post-merge affected summary {"a" * 12} passed',
                          ' '.join(verdict['basis']))
        with self.subTest('no rollback'):
            self.settings()
            verdict = self.check('deploy-prod')
            self.assertIn('no rollback method is set for deploy-prod; a full suite is required',
                          verdict['reasons'])
            self.assertNotIn('no full suite needed', ' '.join(verdict['reasons']))
        with self.subTest('a failing condition says a full suite is required'):
            self.settings(rollback='git revert, then deploy again')
            self.history(('deploy-prod', self.deployed, 'failed'))
            reason = self.check('deploy-prod')['reasons'][0]
            self.assertIn('no successful deploy-prod in the deploy history', reason)
            self.assertTrue(reason.endswith('a full suite is required'), reason)

    def test_a_summary_from_an_ancestor_of_the_last_deploy_also_covers_it(self):
        older = self.deployed
        self.deployed = self.head
        self.head = self.commit('later still')
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        self.summary(older)
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')

    def test_without_a_rollback_method_the_full_suite_is_still_needed(self):
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        self.summary(self.deployed)
        for label, rollback in (('not set', None), ('blank', '  ')):
            with self.subTest(label):
                self.settings()
                if rollback:
                    self.write(self.project_file, self.project_file.read_text()
                               + f'[actions.deploy-prod]\nrollback = "{rollback}"\n')
                self.assertEqual(self.check('deploy-prod')['reasons'], [
                    'no rollback method is set for deploy-prod; a full suite is required'] + [
                    f'no passing full-suite record for {self.head[:12]}: {suite["command"]} '
                    f'(in {suite["cwd"]})' for suite in SUITES])

    def test_a_summary_that_does_not_cover_this_deploy_needs_the_full_suite(self):
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        with self.subTest('no summary'):
            self.assert_full_suite('deploy-prod', 'no post-merge affected summary for the content')
        with self.subTest('the summary failed'):
            self.summary(self.deployed, passed=False)
            self.assert_full_suite('deploy-prod', 'did not pass')
        with self.subTest('the summary starts after the last deploy'):
            later = self.commit('one more')
            self.head = self.commit('and the version to deploy')
            self.summary(later)
            self.assert_full_suite('deploy-prod', f'starts at {later[:12]}, not at the last '
                                                  f'successful deploy-prod commit '
                                                  f'{self.deployed[:12]}')
        with self.subTest('a full-suite pass still allows'):
            self.gate_record()
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            self.assertIn(f'every registered full suite passed for {self.head[:12]}',
                          verdict['basis'])

    def test_the_summary_must_test_the_version_to_deploy(self):
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        self.summary(self.deployed, ref=self.deployed)
        self.assert_full_suite('deploy-prod', 'no post-merge affected summary for the content')

    def test_without_a_usable_last_deploy_the_full_suite_is_needed(self):
        self.summary(self.deployed)
        with self.subTest('no history'):
            self.assert_full_suite('deploy-prod', 'no deploy history')
        cases = (
            ('only a failed deploy', [('deploy-prod', self.deployed, 'failed')],
             'no successful deploy-prod in the deploy history'),
            ('a deploy-test does not count for deploy-prod',
             [('deploy-test', self.deployed, 'succeeded')],
             'no successful deploy-prod in the deploy history'),
            ('the commit is not in the repository', [('deploy-prod', 'f' * 40, 'succeeded')],
             f'commit `{"f" * 40}` is not in this repository'),
            ('a later failure, as when the new version went in and then failed',
             [('deploy-prod', self.deployed, 'succeeded'), ('deploy-prod', self.head, 'failed')],
             'a deploy-prod failed at 2026-11-02T10:00:00+00:00 after the last successful one'),
            ('a failure and a failed rollback after it',
             [('deploy-prod', self.deployed, 'succeeded'), ('deploy-prod', self.head, 'failed'),
              ('deploy-prod', self.deployed, 'failed')],
             'a deploy-prod failed at 2026-11-03T10:00:00+00:00 after the last successful one'))
        for label, rows, reason in cases:
            with self.subTest(label):
                self.history(*rows)
                self.assert_full_suite('deploy-prod', reason)

    def test_the_last_deploy_must_be_an_ancestor_of_the_version(self):
        git(self.repo, 'switch', '-q', '-c', 'side', self.deployed)
        side = self.commit('elsewhere', 'side.txt')
        git(self.repo, 'switch', '-q', 'dev')
        self.history(('deploy-prod', side, 'succeeded'))
        self.summary(self.deployed)
        self.assert_full_suite('deploy-prod', f'the last successful deploy-prod commit '
                                              f'{side[:12]} is not an ancestor of {self.head[:12]}')
        with self.subTest('rolling back to an older version'):
            self.history(('deploy-prod', self.head, 'succeeded'))
            git(self.repo, 'reset', '-q', '--hard', self.deployed)
            self.head = self.deployed
            self.assert_full_suite('deploy-prod', 'is not an ancestor of')

    def test_a_missing_rollback_says_where_to_set_it_and_what_to_run_after(self):
        self.settings()
        fix = ('to deploy without a full suite, first set `rollback = "<how to roll back>"` '
               f'under [actions.deploy-prod] in the project layer {self.project_file} (the '
               "global layer's `rollback` does not count)")
        with self.subTest('no deploy history: no affected run can cover it'):
            self.assertEqual(self.check('deploy-prod')['fixes'], [
                fix, 'no post-merge affected run can cover this deploy (no deploy history '
                     f'({self.history_file})); only a full suite can'])
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        run = ('run the post-merge affected tests from the last successful deploy-prod '
               f'(2026-11-01T10:00:00+00:00) in {self.repo}: uv run --no-project python '
               f'{SUITE_GATE} affected --purpose post-merge --base {self.deployed} (it can queue for several '
               'minutes for a host slot: run it in the background and do not wrap it in '
               '`timeout`); then check again')
        with self.subTest('with a last deploy'):
            self.assertEqual(self.check('deploy-prod')['fixes'], [fix, run])
            lines = self.run_tool('check', '--action', 'deploy-prod').stdout.splitlines()
            self.assertEqual(lines[1:], [f'Fix: {fix}', f'Fix: {run}'])

    def test_an_uncovered_deploy_prints_the_affected_run_to_do(self):
        with self.subTest('no deploy history'):
            self.assertEqual(self.check('deploy-prod')['fixes'], [
                'no post-merge affected run can cover this deploy (no deploy history '
                f'({self.history_file})); only a full suite can'])
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        fix = ('run the post-merge affected tests from the last successful deploy-prod '
               f'(2026-11-01T10:00:00+00:00) in {self.repo}: uv run --no-project python '
               f'{SUITE_GATE} affected --purpose post-merge --base {self.deployed} (it can queue for several '
               'minutes for a host slot: run it in the background and do not wrap it in '
               '`timeout`); then check again')
        with self.subTest('no summary'):
            self.assertEqual(self.check('deploy-prod')['fixes'], [fix])
        with self.subTest('the summary starts after the last deploy'):
            later = self.commit('one more')
            self.head = self.commit('and the version to deploy')
            self.summary(later)
            self.assertEqual(self.check('deploy-prod')['fixes'], [fix])
            lines = self.run_tool('check', '--action', 'deploy-prod').stdout.splitlines()
            self.assertEqual(lines[1:], [f'Fix: {fix}'])
        with self.subTest('an allowed deploy has no fixes'):
            self.summary(self.deployed)
            self.assertNotIn('fixes', self.check('deploy-prod'))

    def test_a_runbook_is_shown_with_the_paths_changed_since_the_last_deploy(self):
        self.write(self.project_file, '[actions.deploy-prod]\n'
                                      'rollback = "git revert, then deploy again"\n'
                                      'runbook = "docs/deploy.md"\n')
        self.commit('web change', 'web.txt')
        (self.repo / 'agent' / 'service').mkdir(parents=True)
        (self.repo / 'web').mkdir()
        self.commit('agent change', 'agent/service/x.txt')
        self.head = self.commit('web change', 'web/y.txt')
        with self.subTest('ask: no deploy history'):
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'ask')
            self.assertEqual(verdict['runbook'], dict(
                path='docs/deploy.md', changed_paths=None,
                changed_paths_unknown=f'no deploy history ({self.history_file})'))
            lines = self.run_tool('check', '--action', 'deploy-prod').stdout.splitlines()
            self.assertEqual(lines[1:3], [
                'Read first: docs/deploy.md',
                'Changed top-level paths: cannot list them: no deploy history '
                f'({self.history_file})'])
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        self.summary(self.deployed)
        with self.subTest('allow'):
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            self.assertEqual(verdict['runbook'], dict(
                path='docs/deploy.md', changed_paths=['agent', 'b.txt', 'web', 'web.txt']))
            lines = self.run_tool('check', '--action', 'deploy-prod').stdout.splitlines()
            self.assertEqual(lines[1:3], [
                'Read first: docs/deploy.md',
                'Changed top-level paths since the last successful deploy-prod: agent, '
                'b.txt, web, web.txt'])
            self.assertTrue(lines[3].startswith('Next steps: '), lines)
        with self.subTest('a runbook in the global layer does not count'):
            self.settings(rollback='git revert, then deploy again')
            self.write(self.global_file, self.global_file.read_text()
                       + 'runbook = "docs/deploy.md"\n')
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            self.assertNotIn('runbook', verdict)

    def test_a_blank_runbook_counts_as_unset(self):
        self.write(self.project_file, '[actions.deploy-prod]\nrunbook = "  "\n')
        self.assertNotIn('runbook', self.check('deploy-prod'))
        self.assertNotIn('Read first:', self.run_tool('check', '--action', 'deploy-prod').stdout)

    def test_changed_paths_keep_non_ascii_names_and_both_ends_of_a_move(self):
        self.write(self.project_file, '[actions.deploy-prod]\nrunbook = "docs/deploy.md"\n')
        (self.repo / 'old').mkdir()
        self.deployed = self.commit('old place', 'old/a.txt')
        self.history(('deploy-prod', self.deployed, 'succeeded'))
        (self.repo / 'new').mkdir()
        git(self.repo, 'mv', 'old/a.txt', 'new/a.txt')
        git(self.repo, 'commit', '-q', '-m', 'move')
        (self.repo / '文件').mkdir()
        self.commit('docs', '文件/說明.md')
        self.assertEqual(self.check('deploy-prod')['runbook']['changed_paths'],
                         ['new', 'old', '文件'])
        self.assertIn('Changed top-level paths since the last successful deploy-prod: new, old, '
                      '文件', self.run_tool('check', '--action', 'deploy-prod').stdout)

    def test_a_changed_target_needs_the_full_suite(self):
        self.history(('deploy-test', self.deployed, 'succeeded', 'old staging'))
        self.summary(self.deployed)
        self.assert_full_suite('deploy-test', 'the deploy target changed since the last '
                                              'successful deploy-test (then "old staging", now '
                                              f'"{self.TARGET}")')

    def test_a_success_after_a_failure_is_the_new_last_deploy(self):
        middle = self.head
        self.head = self.commit('version to deploy')
        self.history(('deploy-prod', self.deployed, 'succeeded'),
                     ('deploy-prod', middle, 'failed'), ('deploy-prod', middle, 'succeeded'))
        # A summary starting at the newer success only covers the deploy if that success counts.
        self.summary(middle)
        verdict = self.check('deploy-prod')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        self.assertIn(f'covering the last successful deploy-prod {middle[:12]}',
                      ' '.join(verdict['basis']))

    def test_a_partial_deploy_is_no_base_and_the_check_says_it_skipped_it(self):
        self.write(self.project_file, '[actions.deploy-prod]\n'
                                      'rollback = "git revert, then deploy again"\n'
                                      'runbook = "docs/deploy.md"\n')
        (self.repo / 'agent').mkdir()
        app_only = self.commit('agent change', 'agent/x.txt')
        self.head = self.commit('version to deploy', 'web.txt')
        self.history(('deploy-prod', self.deployed, 'succeeded'),
                     ('deploy-prod', app_only, 'succeeded'), partial=(2,))
        with self.subTest('a summary from the partial deploy does not cover the agent change'):
            self.summary(app_only)
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'ask')
            self.assertIn(f'not at the last successful deploy-prod commit {self.deployed[:12]}',
                          ' '.join(verdict['reasons']))
            self.assertIn(f'--base {self.deployed} (it can queue', verdict['fixes'][0])
        self.summary(self.deployed)
        verdict = self.check('deploy-prod')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        self.assertEqual(verdict['deploy_base'], dict(
            commit=self.deployed, at='2026-11-01T10:00:00+00:00', skipped_partial=1))
        self.assertEqual(verdict['runbook']['changed_paths'], ['agent', 'b.txt', 'web.txt'])
        lines = self.run_tool('check', '--action', 'deploy-prod').stdout.splitlines()
        self.assertEqual(lines[1:4], [
            f'Deploy base: the last full deploy-prod {self.deployed[:12]} '
            '(2026-11-01T10:00:00+00:00); skipped 1 partial deploy(s) after it',
            'Read first: docs/deploy.md',
            'Changed top-level paths since the last successful deploy-prod: agent, b.txt, '
            'web.txt'])
        with self.subTest('a full deploy after it is the base again, with no note'):
            self.history(('deploy-prod', self.deployed, 'succeeded'),
                         ('deploy-prod', app_only, 'succeeded'),
                         ('deploy-prod', app_only, 'succeeded'), partial=(2,))
            self.summary(app_only)
            verdict = self.check('deploy-prod')
            self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
            self.assertNotIn('deploy_base', verdict)

    def test_only_partial_deploys_need_the_full_suite(self):
        self.summary(self.deployed)
        self.history(('deploy-prod', self.deployed, 'succeeded'),
                     ('deploy-prod', self.head, 'succeeded'), partial=(1, 2))
        self.assert_full_suite('deploy-prod', 'no successful deploy-prod in the deploy history '
                                              'except 2 partial deploy(s)')
        self.assertNotIn('deploy_base', self.check('deploy-prod'))

    def test_a_version_that_takes_a_partial_deploy_back_needs_the_full_suite(self):
        version = self.head
        self.write(self.project_file, '[actions.deploy-prod]\n'
                                      'rollback = "git revert, then deploy again"\n'
                                      'runbook = "docs/deploy.md"\n')
        newer = self.commit('app change deployed alone', 'app.txt')
        git(self.repo, 'reset', '-q', '--hard', version)
        self.history(('deploy-prod', self.deployed, 'succeeded'),
                     ('deploy-prod', newer, 'succeeded'), partial=(2,))
        self.summary(self.deployed)
        self.assert_full_suite('deploy-prod', f'the partial deploy-prod commit {newer[:12]} '
                                              '(2026-11-02T10:00:00+00:00) is not an ancestor '
                                              f'of {version[:12]}, so this deploy would take '
                                              'the services it updated back')
        verdict = self.check('deploy-prod')
        self.assertNotIn('deploy_base', verdict)
        self.assertIsNone(verdict['runbook']['changed_paths'])
        self.assertNotIn('Deploy base:', self.run_tool('check', '--action', 'deploy-prod').stdout)

    def test_a_failure_after_a_partial_deploy_leaves_what_runs_unknown(self):
        later = self.head
        self.head = self.commit('version to deploy')
        self.summary(self.deployed)
        self.history(('deploy-prod', self.deployed, 'succeeded'),
                     ('deploy-prod', later, 'succeeded'), ('deploy-prod', later, 'failed'),
                     partial=(2,))
        self.assert_full_suite('deploy-prod', 'a deploy-prod failed at 2026-11-03T10:00:00+00:00 '
                                              'after the last successful one')
        with self.subTest('a partial success after the failure is still no base'):
            self.history(('deploy-prod', self.deployed, 'succeeded'),
                         ('deploy-prod', later, 'failed'), ('deploy-prod', later, 'succeeded'),
                         partial=(3,))
            self.assert_full_suite('deploy-prod', 'a deploy-prod failed at '
                                                  '2026-11-02T10:00:00+00:00')

    def test_a_row_with_partial_false_is_a_full_deploy(self):
        self.write(self.history_file, json.dumps(dict(
            at='2026-11-01T10:00:00+00:00', action='deploy-prod', target=None,
            commit=self.deployed, result='succeeded', approval='preauth', partial=False)) + '\n')
        self.summary(self.deployed)
        verdict = self.check('deploy-prod')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        self.assertNotIn('deploy_base', verdict)

    def record(self, *args, **kwargs):
        return self.run_tool('record', *args, path=self.path, **kwargs)

    def deploy_flow(self, action, commit, result='succeeded', *flags, lat=None):
        """Record a deploy done under pre-authorization, with no one to notify."""
        lat = lat or self.repo / '.lat'
        self.write(lat / 'preauth-records' / f'{SESSION}-r1-no-recipient.jsonl',
                   ''.join(json.dumps(dict(id=name, sender='orch', recorded=[], not_live=[],
                                           self_names=[], at=at)) + '\n'
                           for name, at in (('none-1', '2026-11-03T10:00:00+00:00'),
                                            ('none-2', '2026-11-03T10:10:00+00:00'))))
        return self.record('--action', action, '--commit', commit, '--basis', f'allow {action}',
                           '--result', result, '--started', '2026-11-03T10:05:00+00:00',
                           '--notice-before', 'none-1', '--notice-after', 'none-2', *flags)

    def history_rows(self, path=None):
        path = path or self.history_file
        return [json.loads(line) for line in path.read_text().splitlines()]

    def test_a_recorded_deploy_is_the_next_check_s_last_deploy(self):
        result = self.deploy_flow('deploy-test', self.deployed[:10])
        self.assertEqual(result.returncode, 0, result.stderr)
        [row] = self.history_rows()
        self.assertEqual({key: row[key] for key in ('action', 'target', 'commit', 'result',
                                                    'approval')},
                         dict(action='deploy-test', target=self.TARGET, commit=self.deployed,
                              result='succeeded', approval='preauth'))
        self.assertTrue(row['at'])
        self.assertEqual(len(self.records()), 1)
        self.summary(self.deployed)
        self.assertEqual(self.check('deploy-test')['verdict'], 'allow')
        self.assertEqual(self.deploy_flow('deploy-test', self.head, 'failed').returncode, 0)
        self.assert_full_suite('deploy-test', 'a deploy-test failed')

    def test_a_partial_deploy_record_marks_its_history_row(self):
        self.assertEqual(self.deploy_flow('deploy-test', self.deployed).returncode, 0)
        result = self.deploy_flow('deploy-test', self.head, 'succeeded', '--partial')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([row.get('partial') for row in self.history_rows()], [None, True])
        self.summary(self.deployed)
        self.assertEqual(self.check('deploy-test')['deploy_base']['commit'], self.deployed)
        with self.subTest('a record that writes no deploy history refuses --partial'):
            result = self.record('--kind', 'bug-intake', '--issue', '#1', '--source', 's',
                                 '--self-reported', 'a', '--clear-expected', 'b',
                                 '--single-ticket', 'c', '--restores-stated', 'd',
                                 '--no-existing-guard', 'e', '--partial')
            self.assertEqual(result.returncode, 1)
            self.assertIn('--partial is for a deploy-test or deploy-prod record', result.stderr)
            self.assertEqual(len(self.records()), 2)

    def test_an_unknown_commit_is_refused_before_anything_is_written(self):
        result = self.deploy_flow('deploy-prod', 'f' * 40)
        self.assertEqual(result.returncode, 1)
        self.assertIn('is not in', result.stderr)
        self.assertEqual(self.records(), [])
        self.assertFalse(self.history_file.exists())

    def test_merge_and_push_records_write_no_deploy_history(self):
        self.decision('DEP-1')
        for action in ('merge', 'push'):
            with self.subTest(action):
                self.assertEqual(self.record('--kind', 'manual', '--action', action, '--branch',
                                             'dev', '--commit', self.head, '--question', 'DEP-1',
                                             '--result', 'succeeded').returncode, 0)
        self.assertEqual(len(self.records()), 2)
        self.assertFalse(self.history_file.exists())

    def test_a_manual_deploy_is_recorded_and_found_by_the_next_check(self):
        self.decision('DEP-1')
        result = self.record('--kind', 'manual', '--action', 'deploy-prod', '--commit',
                             self.deployed, '--result', 'succeeded', '--question', 'DEP-1')
        self.assertEqual(result.returncode, 0, result.stderr)
        [row] = self.history_rows()
        self.assertEqual((row['approval'], row['question'], row['commit'], row['target']),
                         ('manual', 'DEP-1', self.deployed, None))
        self.assertEqual([(entry['kind'], entry['question'], entry['commit'])
                          for entry in self.records()], [('manual', 'DEP-1', self.deployed)])
        self.assertIn(f'人工核准（合併、推送、部署）\n- deploy-prod {self.deployed}：succeeded；人工核准，'
                      '待決 DEP-1', self.run_tool('report').stdout)
        self.summary(self.deployed)
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')

    def test_a_manual_record_needs_an_answered_decision_and_a_deploy(self):
        self.decision('DEP-2', status='pending', answer=False)
        for label, args, reason in (
                ('pending decision', ('--action', 'deploy-prod', '--question', 'DEP-2'),
                 'DEP-2 status is pending'),
                ('missing decision', ('--action', 'deploy-prod', '--question', 'DEP-9'),
                 'not found'),
                ('no question', ('--action', 'deploy-prod'), 'needs --question'),
                ('not a deploy', ('--action', 'install-host', '--question', 'DEP-2'),
                 'not `install-host`')):
            with self.subTest(label):
                result = self.record('--kind', 'manual', '--commit', self.deployed, '--result',
                                     'succeeded', *args)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertFalse(self.history_file.exists())

    def test_a_deploy_from_another_repo_s_controller_lands_in_the_deployed_repo(self):
        controller = self.root / 'controller'
        controller.mkdir()
        git(controller, 'init', '-q', '-b', 'dev')
        git(controller, 'config', 'user.email', 't@example.com')
        git(controller, 'config', 'user.name', 'T')
        git(controller, 'commit', '-q', '--allow-empty', '-m', 'first')
        (controller / '.lat').mkdir()
        (self.repo / '.lat' / 'sessions').rename(controller / '.lat' / 'sessions')
        self.write(self.project_file, 'integration_branch = "dev"\n'
                   + self.project_file.read_text())
        flags = ('--workspace', str(self.repo), '--controller-workspace', str(controller))
        result = self.deploy_flow('deploy-prod', self.deployed, 'succeeded', *flags,
                                  lat=controller / '.lat')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((controller / '.lat' / 'deploy-history.jsonl').exists())
        [row] = self.history_rows()
        self.assertEqual(row['commit'], self.deployed)
        self.summary(self.deployed)
        verdict = self.check('deploy-prod', '--workspace', str(self.repo), cwd=controller)
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])


GLOBAL_FILE = """# my notes
version = 1

[actions.merge]
allow = true  # keep merging
branches = ["dev"]
source = "D-1"

# pushing
[actions.push]
allow = true
branches = [
  "dev",  # the one
  # and the other
  "rel[1]",
]
source = "D-1"

# advisor scope
[advisor]
extended = true
source = "D-1"
may_settle = [
  "details [of] the spec",
]
"""


class BoardTests(PreauthCase):
    """The board's `board preauth-read` and `board preauth-write`, run the way the board does."""

    def setUp(self):
        super().setUp()
        self.state = self.root / 'state' / 'lat' / 'board'

    def panel_env(self):
        environment = {key: value for key, value in os.environ.items()
                       if key != 'LAT_BOARD_STATE_DIR'}
        environment.update(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config),
                           GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                           XDG_STATE_HOME=str(self.root / 'state'))
        return environment

    def panel(self, *args):
        result = subprocess.run([sys.executable, str(PANEL), 'board', *args], capture_output=True,
                                text=True, cwd=self.repo, env=self.panel_env(), timeout=60)
        return json.loads(result.stdout), result.returncode

    def read(self, workspace=None):
        return self.panel('preauth-read', *([f'--workspace={workspace}'] if workspace else []))[0]

    def write_layer(self, changes, layer='global', sha=None, workspace=None):
        if sha is None:
            sha = self.read(workspace or self.repo)['layers'][layer]['sha256']
        return self.panel('preauth-write', f'--layer={layer}', f'--expected-sha256={sha}',
                          f'--changes={json.dumps(changes)}',
                          *([f'--workspace={workspace or self.repo}'] if layer == 'project' else []))

    def log(self):
        path = self.state / 'preauth-writes.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_changing_one_key_leaves_the_rest_of_the_file_alone(self):
        self.write(self.global_file, GLOBAL_FILE)
        result, code = self.write_layer({'actions': {'push': {'allow': False}}})
        self.assertEqual((result['status'], code), ('ok', 0), result)
        text = self.global_file.read_text()
        source = tomllib.loads(text)['actions']['push']['source']
        self.assertRegex(source, r'^board:\d{4}-.*[+-]\d\d:\d\d$')
        pushing, rest = GLOBAL_FILE.split('[actions.push]\n')
        changed = rest.replace('allow = true', 'allow = false', 1).replace('"D-1"', f'"{source}"', 1)
        self.assertEqual(text, f'{pushing}[actions.push]\n{changed}')
        verdict = self.check('push', '--branch', 'dev')
        self.assertIn('allow-false', verdict['reason_kinds'])
        self.assertEqual(self.log()[0]['changes'],
                         [{'section': 'actions.push', 'key': 'allow', 'value': False}])
        self.assertEqual(result['settings']['layers']['global']['actions']['push']['allow'], False)

    def test_a_kept_key_keeps_its_comment_and_new_list_values_replace_a_multi_line_one(self):
        self.write(self.global_file, GLOBAL_FILE)
        self.assertEqual(self.write_layer({'actions': {
            'merge': {'allow': False},
            'push': {'branches': ['dev', 'next']}}})[0]['status'], 'ok')
        text = self.global_file.read_text()
        self.assertIn('allow = false  # keep merging\n', text)
        self.assertIn('branches = ["dev", "next"]\n', text)
        self.assertIn('# and the other\n', text)
        self.assertNotIn('rel[1]', text)

    def test_a_time_window_stays_and_does_not_block_a_write(self):
        window = '[actions.push]\nallow = true\nhours = "20:00-06:00"\ntimezone = "Asia/Taipei"\n'
        self.write(self.global_file, window)
        self.assertEqual(self.read()['layers']['global']['problems'], [])
        result, _ = self.write_layer({'actions': {'push': {'allow': False}}})
        self.assertEqual(result['status'], 'ok', result)
        pushing = tomllib.loads(self.global_file.read_text())['actions']['push']
        self.assertEqual((pushing['allow'], pushing['hours'], pushing['timezone']),
                         (False, '20:00-06:00', 'Asia/Taipei'))
        self.assertEqual(self.write_layer({'actions': {'push': {'hours': '00:00-01:00'}}})[0]['status'], 'invalid')

    def test_a_window_key_only_the_other_layer_completes_blocks_neither_file(self):
        self.write(self.global_file, '[actions.push]\nhours = "20:00-06:00"\n')
        result, _ = self.write_layer({'actions': {'merge': {'allow': True}}})
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(result['settings']['layers']['global']['problems'], [])
        self.assertEqual(result['settings']['effective'], {'actions': {}, 'advisor': {}})

    def test_comments_inside_a_rewritten_list_stay_in_the_file(self):
        self.write(self.global_file, '[advisor]\nmust_ask = [ # open\n  "a # not a comment", # why a\n'
                                     '  # about b\n  "b",\n] # close\n')
        self.assertEqual(self.write_layer({'advisor': {'must_ask': ['a # not a comment']}})[0]['status'], 'ok')
        text = self.global_file.read_text()
        for comment in ('# open', '# why a', '# about b', '# close'):
            self.assertIn(comment, text)
        self.assertEqual(tomllib.loads(text)['advisor']['must_ask'], ['a # not a comment'])

    def test_inherit_and_an_empty_list_delete_the_key(self):
        self.write(self.global_file, GLOBAL_FILE)
        result, _ = self.write_layer({'actions': {'push': {'allow': None, 'branches': []}}})
        self.assertEqual(result['status'], 'ok', result)
        data = tomllib.loads(self.global_file.read_text())
        self.assertEqual(set(data['actions']['push']), {'source'})
        self.assertEqual(self.log()[0]['changes'][1]['value'], None)

    def test_a_new_may_settle_entry_shows_and_keeps_the_others(self):
        self.write(self.global_file, GLOBAL_FILE)
        result, _ = self.write_layer({'advisor': {'may_settle': ['details [of] the spec', '小範圍 "補票"']}})
        self.assertEqual(result['status'], 'ok', result)
        data = tomllib.loads(self.global_file.read_text())
        self.assertEqual(data['advisor']['may_settle'], ['details [of] the spec', '小範圍 "補票"'])
        self.assertIs(data['advisor']['extended'], True)
        self.assertIn('小範圍', self.run_tool('show').stdout)
        self.assertIn('# advisor scope\n[advisor]\n', self.global_file.read_text())

    def test_the_first_write_creates_the_file(self):
        result, _ = self.write_layer({'actions': {'deploy-prod': {'allow': False}},
                                      'advisor': {'must_ask': ['花錢']}})
        self.assertEqual(result['status'], 'ok', result)
        data = tomllib.loads(self.global_file.read_text())
        self.assertIs(data['actions']['deploy-prod']['allow'], False)
        self.assertEqual(data['advisor']['must_ask'], ['花錢'])

    def test_nothing_changed_writes_nothing(self):
        self.write(self.global_file, GLOBAL_FILE)
        result, code = self.write_layer({'actions': {'push': {'allow': True}}})
        self.assertEqual((result['status'], result['changes'], code), ('ok', [], 0))
        self.assertEqual(self.global_file.read_text(), GLOBAL_FILE)
        self.assertEqual(self.log(), [])

    def test_a_second_writer_from_an_older_read_is_refused(self):
        self.write(self.global_file, GLOBAL_FILE)
        stale = self.read()['layers']['global']['sha256']
        self.assertEqual(self.write_layer({'actions': {'push': {'allow': False}}}, sha=stale)[0]['status'], 'ok')
        after = self.global_file.read_text()
        result, code = self.write_layer({'actions': {'merge': {'allow': False}}}, sha=stale)
        self.assertEqual((result['status'], code), ('conflict', 1))
        self.assertEqual(self.global_file.read_text(), after)
        self.assertEqual(len(self.log()), 1)

    def test_a_broken_file_is_shown_and_refused_unchanged(self):
        broken = GLOBAL_FILE + 'surprise = 1\n'
        self.write(self.global_file, broken)
        view = self.read()['layers']['global']
        self.assertIn('unknown key `surprise`', view['problems'][0])
        self.assertEqual((view['actions'], view['advisor']), ({}, {}))
        self.assertEqual(self.read()['effective'], {'actions': {}, 'advisor': {}})
        result, code = self.write_layer({'actions': {'push': {'allow': False}}}, sha=view['sha256'])
        self.assertEqual((result['status'], code), ('invalid', 1))
        self.assertIn('unknown key `surprise`', result['problems'][0])
        self.assertEqual(self.global_file.read_text(), broken)
        self.write(self.global_file, 'not toml [')
        self.assertEqual(self.write_layer({}, sha=view['sha256'])[0]['status'], 'invalid')
        self.assertEqual(self.global_file.read_text(), 'not toml [')

    def test_a_layout_the_editor_cannot_keep_is_refused_unchanged(self):
        inline = 'actions.push.allow = true\n'
        self.write(self.global_file, inline)
        result, _ = self.write_layer({'actions': {'push': {'allow': False}}})
        self.assertEqual(result['status'], 'invalid', result)
        self.assertEqual(self.global_file.read_text(), inline)

    def test_only_what_the_layer_offers_can_be_written(self):
        for changes, layer in (({'actions': {'deploy-test': {'target': 'stage'}}}, 'global'),
                               ({'actions': {'push': {'target': 'stage'}}}, 'project'),
                               ({'actions': {'deploy-prod': {'branches': ['dev']}}}, 'global'),
                               ({'advisor': {'may_settle': ['x']}}, 'project'),
                               ({'advisor': {'extended': False}}, 'global'),
                               ({'actions': {'push': {'source': 'me'}}}, 'global'),
                               ({'actions': {'new-ticket': {'allow': True}}}, 'global'),
                               ({'actions': {'spend': {'allow': True}}}, 'project'),
                               ({'actions': {'push': {'allow': 'yes'}}}, 'global'),
                               ({'actions': {'push': {'branches': ['a b']}}}, 'global'),
                               ({'actions': {'push': {'branches': ['  ']}}}, 'global'),
                               ({'advisor': {'must_ask': 'x'}}, 'global'),
                               ({'version': 1}, 'global')):
            result, code = self.write_layer(changes, layer=layer)
            self.assertEqual((result['status'], code), ('invalid', 1), changes)
        self.assertFalse(self.global_file.exists())
        self.assertFalse(self.project_file.exists())

    def test_log_failure_restores_the_file(self):
        self.write(self.global_file, GLOBAL_FILE)
        self.state.parent.mkdir(parents=True)
        self.state.write_text('not a folder')
        result, code = self.write_layer({'actions': {'push': {'allow': False}}})
        self.assertEqual((result['status'], code), ('log_failed', 1), result)
        self.assertEqual(self.global_file.read_text(), GLOBAL_FILE)

    def test_log_failure_on_a_new_file_removes_it(self):
        self.state.parent.mkdir(parents=True)
        self.state.write_text('not a folder')
        self.assertEqual(self.write_layer({'actions': {'push': {'allow': False}}})[0]['status'], 'log_failed')
        self.assertFalse(self.global_file.exists())

    def test_when_the_restore_fails_too_the_result_says_what_is_in_the_file(self):
        self.write(self.global_file, GLOBAL_FILE)
        spec = importlib.util.spec_from_file_location('lat_preauth_restore', SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        def fail_log(entry):
            self.global_file.write_text(self.global_file.read_text() + '# edited meanwhile\n')
            raise OSError('disk full')

        module.append_board_write = fail_log
        with unittest.mock.patch.dict(os.environ, self.panel_env()):
            sha = module.board_settings()['layers']['global']['sha256']
            result = module.board_write('global', None, sha, {'actions': {'push': {'allow': False}}})
        self.assertEqual(result['status'], 'restore_failed')
        self.assertIn('allow = false', result['current'])
        self.assertIn('edited meanwhile', result['current'])
        self.assertEqual(result['to_undo'][0], '[actions.push] allow 改回 true')
        self.assertEqual(result['to_undo'][1], '[actions.push] source 改回 "D-1"')

    def test_report_lists_this_rounds_writes_to_this_project_and_global(self):
        self.write(self.state / 'preauth-writes.jsonl', ''.join(json.dumps(entry) + '\n' for entry in (
            dict(at='2026-01-01T00:00:00+00:00', kind='board', layer='global', source='board:x',
                 file=str(self.global_file), changes=[{'section': 'actions.merge', 'key': 'allow', 'value': True}]),
            dict(at='2026-06-01T00:00:00+00:00', kind='board', layer='project', source='board:x',
                 file=str(self.root / 'other' / '.lat' / 'preauth.toml'),
                 changes=[{'section': 'actions.deploy-prod', 'key': 'allow', 'value': True}]))))
        self.session(started_at_utc='2026-03-01T00:00:00+00:00')
        self.write(self.global_file, GLOBAL_FILE)
        self.assertEqual(self.write_layer({'actions': {'push': {'allow': False}}})[0]['status'], 'ok')
        self.assertEqual(self.write_layer({'actions': {'push': {'allow': True}}}, layer='project')[0]['status'], 'ok')
        result = self.run_tool('report')
        self.assertEqual(result.returncode, 0, result.stderr)
        writes = result.stdout.split('### 設定寫入')[1]
        self.assertIn(f'看板 global：[actions.push] allow = false', writes)
        self.assertIn(f'→ {self.global_file}', writes)
        self.assertIn(f'看板 project：[actions.push] allow = true', writes)
        self.assertNotIn('actions.merge', writes)
        self.assertNotIn('deploy-prod', writes)
        for bad in (b'not json\n', b'\xff\n', b'[]\n',
                    json.dumps(dict(at='later', file=str(self.global_file), changes=[])).encode() + b'\n',
                    json.dumps(dict(at='2026-06-01T00:00:00+00:00', file=str(self.global_file),
                                    changes=[{}])).encode() + b'\n'):
            with open(self.state / 'preauth-writes.jsonl', 'ab') as log:
                log.write(bad)
            result = self.run_tool('report')
            self.assertEqual(result.returncode, 0, (bad, result.stderr))
            self.assertIn('讀不懂', result.stdout.split('### 設定寫入')[1])
            self.assertIn('allow = false', result.stdout)
            (self.state / 'preauth-writes.jsonl').write_bytes(
                (self.state / 'preauth-writes.jsonl').read_bytes().removesuffix(bad))

    def test_the_project_layer_from_a_worktree_is_the_main_checkouts_file(self):
        self.write(self.project_file, '[actions.deploy-test]\nallow = true\ntarget = "stage"\n')
        self.write(self.global_file, '[actions.deploy-test]\nallow = false\n')
        worktree = self.root / 'tree'
        git(self.repo, 'worktree', 'add', '-q', str(worktree), '-b', 'side')
        result, _ = self.write_layer({'actions': {'deploy-test': {'allow': None, 'target': ''}}},
                                     layer='project', workspace=worktree)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(set(tomllib.loads(self.project_file.read_text())['actions']['deploy-test']), {'source'})
        effective = result['settings']['effective']['actions']['deploy-test']
        self.assertEqual((effective['allow']['value'], effective['allow']['layer']), (False, 'global'))
        self.assertNotIn('target', effective)

    def test_read_gives_each_layer_and_the_merged_result(self):
        self.write(self.global_file, GLOBAL_FILE)
        self.write(self.project_file, '[actions.push]\nallow = false\n[advisor]\nmust_ask = ["x"]\n')
        view = self.read(self.repo)
        self.assertEqual(view['effective']['actions']['push']['allow']['layer'], 'project')
        self.assertEqual(view['effective']['actions']['push']['branches']['layer'], 'global')
        self.assertEqual(view['effective']['advisor']['may_settle']['layer'], 'global')
        self.assertNotIn('must_ask', view['effective']['advisor'])
        self.assertIs(view['project_advisor'], True)
        self.assertEqual(self.read()['layers'].keys(), {'global'})

    def test_a_controller_folder_outside_git_reads_and_writes_its_own_project_layer(self):
        shutil.rmtree(self.repo / '.git')
        (self.repo / '.git').mkdir()  # as lat-session activates a folder outside Git
        view = self.read(self.repo)
        self.assertEqual(view['layers']['project']['path'], str(self.project_file))
        result, _ = self.write_layer({'actions': {'appearance': {'allow': True}}},
                                     layer='project', workspace=self.repo)
        self.assertEqual(result['status'], 'ok', result)
        self.assertIs(tomllib.loads(self.project_file.read_text())['actions']['appearance']['allow'],
                      True)
        self.assertEqual(result['settings']['effective']['actions']['appearance']['allow']['layer'],
                         'project')
        with self.subTest('a broken repo is not read as a plain folder'):
            broken = self.root / 'broken'
            (broken / 'sub').mkdir(parents=True)
            (broken / '.git').write_text('gitdir: /nonexistent/for-854\n')
            view = self.read(broken / 'sub')
            self.assertEqual(view['layers'].keys(), {'global'})
            self.assertIn('Git could not read', ' '.join(view['problems']))
            result, _ = self.write_layer({'actions': {'appearance': {'allow': True}}},
                                         layer='project', sha='', workspace=broken / 'sub')
            self.assertEqual(result['status'], 'invalid')
            self.assertFalse((broken / 'sub' / '.lat').exists())



class RemovedOptionTests(WriteCase):
    """The controller layer and earlier-answer citations are gone from the command line."""

    def test_removed_options_are_rejected_as_unknown(self):
        self.decision('D-1', ['- grant: controller merge allow=true'])
        for label, args, reason in (
                ('grant --layer controller',
                 ('grant', '--layer', 'controller', '--action', 'merge', '--allow', 'true',
                  '--source', 'D-1'), "invalid choice: 'controller'"),
                ('check --precedent', ('check', '--action', 'merge', '--branch', 'dev',
                                       '--precedent', 'D-1'), 'unrecognized arguments'),
                ('record --kind precedent',
                 ('record', '--kind', 'precedent', '--source', 'D-1 r1', '--basis', 'same'),
                 "invalid choice: 'precedent'"),
                ('record --decision', ('record', '--kind', 'bug-intake', '--decision', 'D-1'),
                 'unrecognized arguments')):
            with self.subTest(label):
                result = self.run_tool(*args)
                self.assertEqual(result.returncode, 2, result.stdout)
                self.assertIn(reason, result.stderr)
        self.assertEqual(self.records(), [])
        self.assertNotIn('preauth', json.loads((self.sessions / f'{SESSION}.json').read_text()))


class DoTests(NoticeCase):
    """`do` runs check, notice, the command, notice and record in one process. The hcom is a
    stub and the command touches a marker file, so no notice or deploy is real."""

    def setUp(self):
        super().setUp()
        self.other_sessions(('kela', 'active'))
        self.write(self.global_file, '[actions.install-host]\nallow = true\n'
                                     '[actions.deploy-test]\nallow = true\n')
        self.write(self.project_file, '[actions.deploy-test]\ntarget = "staging"\n')
        self.gate_record()
        self.marker = self.root / 'ran'
        self.head = git(self.repo, 'rev-parse', 'HEAD')

    def do(self, command, *extra, action='install-host'):
        return self.run_tool('do', '--action', action, '--commit', self.head, *extra, '--',
                             *command, path=f'{self.bin}:{os.environ["PATH"]}')

    def touch(self, code=0):
        return ['sh', '-c', f'touch {self.marker}; exit {code}']

    def records(self):
        path = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def hand_chain(self, result):
        """The chain the docs used to teach, for comparing the record it leaves."""
        tool = lambda *args: self.run_tool(*args, path=f'{self.bin}:{os.environ["PATH"]}')
        checked = tool('check', '--action', 'install-host', '--commit', self.head).stdout
        before = tool('notice', '--text', 'hand before').stdout.strip()
        started = tool('now').stdout.strip()
        after = tool('notice', '--text', 'hand after').stdout.strip()
        done = tool('record', '--action', 'install-host', '--commit', self.head, '--basis',
                    checked.splitlines()[0], '--result', result, '--started', started,
                    '--notice-before', before, '--notice-after', after)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_allow_runs_the_command_and_records_succeeded_like_the_hand_chain(self):
        result = self.do(self.touch())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.marker.exists())
        self.assertEqual([item[-1] for item in self.sent()],
                         [f'開始 install-host（{self.head}）', f'install-host：succeeded（{self.head}）'])
        self.hand_chain('succeeded')
        done, by_hand = self.records()
        self.assertEqual(set(done), set(by_hand))
        self.assertEqual((done['kind'], done['action'], done['commit'], done['result']),
                         ('auto', 'install-host', self.head, 'succeeded'))
        self.assertEqual(done['basis'], by_hand['basis'])
        self.assertEqual((done['notice_before'], done['notice_after']), (500, 501))
        self.assertIn('started', done)

    def test_a_failing_command_still_gets_the_after_notice_and_a_failed_record(self):
        result = self.do(self.touch(3))
        self.assertEqual(result.returncode, 3)
        self.assertTrue(self.marker.exists())
        self.assertEqual(len(self.sent()), 2)
        self.assertIn('failed', self.sent()[1][-1])
        self.assertEqual([item['result'] for item in self.records()], ['failed'])

    def test_a_check_that_asks_runs_nothing(self):
        self.write(self.global_file, '[actions.install-host]\nallow = false\n')
        result = self.do(self.touch())
        self.assertEqual(result.returncode, 1)
        self.assertIn('check did not allow install-host', result.stderr)
        self.assertIn('ask install-host', result.stderr)
        self.assertFalse(self.marker.exists())
        self.assertEqual((self.sent(), self.records()), ([], []))

    def test_a_refused_before_notice_runs_nothing(self):
        self.mode.write_text('fail')
        result = self.do(self.touch())
        self.assertEqual(result.returncode, 2)
        self.assertIn('hcom send failed', result.stderr)
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.records(), [])

    def test_a_named_recipient_who_is_offline_is_refused_before_the_command(self):
        result = self.do(self.touch(), '--to', 'ghost')
        self.assertEqual(result.returncode, 1)
        self.assertIn('not live on HCOM: ghost', result.stderr)
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.records(), [])

    def test_without_other_controllers_it_records_none_ids(self):
        (self.sessions / 'kela-session.json').unlink()
        result = self.do(self.touch())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sent(), [])
        self.assertEqual([(i['notice_before'], i['notice_after']) for i in self.records()],
                         [('none-1', 'none-2')])

    def test_a_refused_after_notice_says_the_command_ran_and_the_record_may_be_missing(self):
        result = self.do(['sh', '-c', f'touch {self.marker}; printf fail > {self.mode}'])
        self.assertEqual(result.returncode, 2)
        self.assertTrue(self.marker.exists())
        self.assertIn('the command ran and succeeded, but the after-notice or record step failed', result.stderr)
        self.assertEqual(self.records(), [])

    def test_a_command_that_cannot_start_is_recorded_as_failed(self):
        result = self.do(['/no/such/command'])
        self.assertEqual(result.returncode, 127)
        self.assertEqual([item['result'] for item in self.records()], ['failed'])

    def test_deploys_still_write_the_deploy_history(self):
        result = self.do(self.touch(), action='deploy-test')
        self.assertEqual(result.returncode, 0, result.stderr)
        history = [json.loads(line) for line in
                   (self.repo / '.lat' / 'deploy-history.jsonl').read_text().splitlines()]
        self.assertEqual([(i['action'], i['target'], i['commit'], i['result'], i['approval'])
                          for i in history],
                         [('deploy-test', 'staging', self.head, 'succeeded', 'preauth')])
        with self.subTest('--partial reaches the history row'):
            self.assertEqual(self.do(self.touch(), '--partial', action='deploy-test').returncode,
                             0)
            last = json.loads((self.repo / '.lat' / 'deploy-history.jsonl').read_text()
                              .splitlines()[-1])
            self.assertIs(last['partial'], True)
        with self.subTest('--partial is refused for install-host before anything runs'):
            self.marker.unlink()
            result = self.do(self.touch(), '--partial')
            self.assertEqual(result.returncode, 1)
            self.assertIn('--partial is for deploy-test and deploy-prod', result.stderr)
            self.assertFalse(self.marker.exists())

    def test_actions_without_notices_and_a_missing_command_are_refused(self):
        for label, args, reason in (
                ('merge without a branch',
                 ('do', '--action', 'merge', '--commit', 'x', '--', 'true'),
                 'merge needs --branch'),
                ('a branch for a deploy',
                 ('do', '--action', 'install-host', '--branch', 'dev', '--commit', 'x', '--',
                  'true'), '--branch and --question are for merge and push'),
                ('no command', ('do', '--action', 'install-host', '--commit', 'x'),
                 'give the command after `--`')):
            with self.subTest(label):
                result = self.run_tool(*args)
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)


HOOK_SETUP = Path(__file__).resolve().parents[1] / 'references/hook-setup.md'


class BranchCase(WriteCase):
    """A dev branch with a bare remote, merge and push of dev allowed, and an hcom that fails on
    any call: merge and push send no notices."""

    def setUp(self):
        super().setUp()
        self.remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(self.remote))
        git(self.repo, 'remote', 'add', 'origin', str(self.remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.before = self.remote_dev()
        self.write(self.global_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n'
                                     '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.bin = self.root / 'bin'
        self.hcom_calls = self.root / 'hcom-calls'
        self.write(self.bin / 'hcom', f'#!/bin/sh\necho "$*" >> {self.hcom_calls}\nexit 1\n')
        (self.bin / 'hcom').chmod(0o755)
        self.sha = self.commit('feat(lat): ready (#313)')
        self.marker = self.root / 'ran'

    def env(self, **sessions):
        """The tool's environment; the session variables are only the ones given."""
        environment = {key: value for key, value in os.environ.items() if key not in (
            'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'LAT_PREAUTH_DO', 'SUITE_GATE_CONFIG')}
        environment.update(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config),
                           GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                           XDG_STATE_HOME=str(self.root / 'state'),
                           SUITE_GATE_STATE_DIR=str(self.gate_state), UV_PYTHON=sys.executable,
                           PATH=f'{self.bin}:{os.environ["PATH"]}', **sessions)
        return environment

    def do(self, action, *extra, command, cwd=None, sessions=None, branch='dev', commit=None):
        sessions = {'CLAUDE_CODE_SESSION_ID': SESSION} if sessions is None else sessions
        return subprocess.run(
            [sys.executable, str(SCRIPT), 'do', '--action', action, '--branch', branch,
             '--commit', commit or self.sha, *extra, '--', *command], capture_output=True,
            text=True, cwd=cwd or self.repo, env=self.env(**sessions), timeout=120)

    def git_push(self, hooks=os.devnull, *spec):
        return ['git', '-c', f'core.hooksPath={hooks}', 'push', '-q', 'origin', *(spec or ['dev'])]

    def touch(self, code=0):
        return ['sh', '-c', f'touch {self.marker}; exit {code}']

    def remote_dev(self):
        return git(self.remote, 'rev-parse', 'dev')


class BranchDoTests(BranchCase):
    """`do` for merge and push: check, run, record, with no notices."""

    def test_an_allowed_push_runs_and_records_auto_with_the_tool_s_own_check_line(self):
        checked = self.run_tool('check', '--action', 'push', '--branch', 'dev', '--commit',
                                self.sha).stdout.splitlines()[0]
        result = self.do('push', command=self.git_push())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.remote_dev(), self.sha)
        self.assertEqual(self.records(), [dict(
            self.records()[0], kind='auto', action='push', target='dev', commit=self.sha,
            basis=checked, result='succeeded')])
        self.assertTrue(checked.startswith(f'allow push dev {self.sha}'))
        self.assertFalse(self.hcom_calls.exists())

    def test_an_allowed_merge_runs_and_records_auto(self):
        result = self.do('merge', command=self.touch())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.marker.exists())
        [entry] = self.records()
        self.assertEqual((entry['kind'], entry['action'], entry['target'], entry['result']),
                         ('auto', 'merge', 'dev', 'succeeded'))
        self.assertTrue(entry['basis'].startswith('allow merge dev'))
        self.assertFalse(self.hcom_calls.exists())

    def test_a_merge_runs_only_with_the_target_branch_checked_out(self):
        """#938: another controller switched the main checkout, and the merge landed there."""
        git(self.repo, 'switch', '-q', '-c', 'fix/other')
        for label in ('another branch', 'detached HEAD'):
            with self.subTest(label):
                if label == 'detached HEAD':
                    git(self.repo, 'switch', '-q', '--detach', 'dev')
                result = self.do('merge', command=self.touch())
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn('merge targets `dev`', result.stderr)
                self.assertIn('on branch `fix/other`' if label == 'another branch'
                              else 'detached HEAD', result.stderr)
                self.assertFalse(self.marker.exists())
                self.assertEqual(self.records(), [])
        git(self.repo, 'switch', '-q', 'dev')
        result = self.do('merge', command=self.touch())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.marker.exists())
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'fix/linked', str(linked))
        where = self.root / 'where'
        result = self.do('merge', '--workspace', str(self.repo), cwd=linked, command=[
            sys.executable, '-c', f'import os; open({str(where)!r}, "w").write(os.getcwd())'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(Path(where.read_text()).resolve(), self.repo.resolve())

    def test_an_ask_without_a_human_answered_question_runs_and_records_nothing(self):
        self.sha = self.commit('chore: no ticket', 'c.txt')
        self.decision('PENDING', status='pending', answer=False)
        self.decision('NO-SOURCE', answer=False)
        for label, extra, reason in (
                ('no --question', (), 'add --question'),
                ('pending decision', ('--question', 'PENDING'), 'PENDING status is pending'),
                ('answered without a 來源 line', ('--question', 'NO-SOURCE'),
                 'NO-SOURCE has no answer section'),
                ('no such decision', ('--question', 'NOPE'), 'not found')):
            with self.subTest(label):
                result = self.do('push', *extra, command=self.touch())
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertFalse(self.marker.exists())
                self.assertEqual(self.records(), [])
        self.assertIn('ask push dev', self.do('push', command=self.touch()).stderr)

    def test_a_pipe_or_semicolon_after_do_cannot_run_an_asked_push(self):
        """The incident: `check … | cut` hid the ask and `;` ran the push anyway."""
        self.sha = self.commit('chore: no ticket', 'c.txt')
        do = (f'{sys.executable} {SCRIPT} do --action push --branch dev --commit {self.sha} -- '
              f'{" ".join(self.git_push())}')
        for line in (f'{do} | cut -c1-25', f'{do}; true', f'{do} 2>&1 | tail -1'):
            with self.subTest(line):
                result = subprocess.run(['sh', '-c', line], capture_output=True, text=True,
                                        cwd=self.repo, env=self.env(CLAUDE_CODE_SESSION_ID=SESSION),
                                        timeout=120)
                self.assertEqual(result.returncode, 0)  # the shell hides the refusal …
                self.assertNotEqual(self.remote_dev(), self.sha)  # … but nothing was pushed
        self.assertEqual(self.records(), [])

    def test_an_ask_with_a_human_answered_question_runs_and_records_manual(self):
        self.sha = self.commit('chore: no ticket', 'c.txt')
        self.decision('PUSH-1')
        result = self.do('push', '--question', 'PUSH-1', command=self.git_push())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.remote_dev(), self.sha)
        [entry] = self.records()
        self.assertEqual({key: entry[key] for key in entry if key != 'at'}, dict(
            kind='manual', action='push', target='dev', commit=self.sha, question='PUSH-1',
            result='succeeded'))
        report = self.run_tool('report').stdout
        self.assertIn(f'人工核准（合併、推送、部署）\n- push dev {self.sha}：succeeded；人工核准，待決 '
                      'PUSH-1', report)
        self.assertIn('依預先授權自動執行\n- 無', report)
        self.assertFalse(self.hcom_calls.exists())

    def test_a_failing_command_is_recorded_failed_with_its_exit_code(self):
        for action in ('merge', 'push'):
            with self.subTest(action):
                result = self.do(action, command=self.touch(3))
                self.assertEqual(result.returncode, 3, result.stderr)
                self.assertEqual(self.records()[-1]['result'], 'failed')
        result = self.do('merge', command=['/no/such/command'])
        self.assertEqual(result.returncode, 127)
        self.assertEqual(self.records()[-1]['result'], 'failed')

    def test_the_command_gets_the_do_marker(self):
        seen = self.root / 'marker.json'
        result = self.do('push', commit=self.sha[:8],  # the marker carries the full commit
                         command=['sh', '-c', f'printf %s "$LAT_PREAUTH_DO" > {seen}'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(seen.read_text()),
                         dict(action='push', branch='dev', commit=self.sha))

    def test_a_branch_name_is_resolved_once_for_check_marker_and_record(self):
        seen = self.root / 'marker.json'
        result = self.do('push', commit='dev',
                         command=['sh', '-c', f'printf %s "$LAT_PREAUTH_DO" > {seen}'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(seen.read_text())['commit'], self.sha)
        [entry] = self.records()
        self.assertEqual(entry['commit'], self.sha)
        self.assertTrue(entry['basis'].startswith(f'allow push dev {self.sha}'))

    def test_nothing_runs_without_an_active_round_to_record_in(self):
        for label, change in (('ended', lambda: self.session(status='ended')),
                              ('no session record',
                               lambda: (self.sessions / f'{SESSION}.json').unlink())):
            with self.subTest(label):
                change()
                result = self.do('merge', command=self.touch())
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertFalse(self.marker.exists())

    def test_notices_options_are_refused(self):
        result = self.do('merge', '--to', 'kela', command=self.touch())
        self.assertEqual(result.returncode, 1)
        self.assertIn('merge sends no notices', result.stderr)
        self.assertFalse(self.marker.exists())

    def test_a_merge_in_another_repo_records_in_the_controller_s_round(self):
        other = self.root / 'other'
        other.mkdir()
        git(other, 'init', '-q', '-b', 'dev')
        git(other, 'commit', '-q', '--allow-empty', '-m', 'first')
        result = self.do('merge', '--workspace', str(other), '--controller-workspace',
                         str(self.repo), command=self.touch(), cwd=other)
        self.assertEqual(result.returncode, 0, result.stderr)
        [entry] = self.records()
        self.assertEqual((entry['kind'], entry['action_repo']), ('auto', str(other)))
        self.assertFalse((other / '.lat' / 'preauth-records').exists())


class BranchRecordTests(WriteCase):
    """Hand-typed auto records for merge and push are gone; manual ones need a human answer."""

    def record(self, *args, **kwargs):
        return self.run_tool('record', *args, **kwargs)

    def test_an_auto_merge_or_push_record_is_refused_and_points_to_do(self):
        for action in ('merge', 'push'):
            with self.subTest(action):
                result = self.record('--action', action, '--branch', 'dev', '--commit',
                                     'abc1234', '--basis', 'allow=true global',
                                     '--result', 'succeeded')
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f'do --action {action} --branch', result.stderr)
        self.assertFalse((self.repo / '.lat' / 'preauth-records').exists())

    def test_a_manual_merge_or_push_needs_a_human_answer_and_writes_no_deploy_history(self):
        self.decision('PUSH-1')
        self.decision('PENDING', status='pending', answer=False)
        self.decision('NO-SOURCE', answer=False)
        base = ('--kind', 'manual', '--commit', 'abc1234', '--result', 'succeeded')
        for label, extra, reason in (
                ('pending', ('--action', 'push', '--branch', 'dev', '--question', 'PENDING'),
                 'PENDING status is pending'),
                ('no 來源 line', ('--action', 'merge', '--branch', 'dev', '--question',
                                 'NO-SOURCE'), 'has no answer section'),
                ('no branch', ('--action', 'push', '--question', 'PUSH-1'), 'needs --branch')):
            with self.subTest(label):
                result = self.record(*base, *extra)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertEqual(self.records(), [])
        for action in ('push', 'merge'):
            result = self.record(*base, '--action', action, '--branch', 'dev', '--question',
                                 'PUSH-1')
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(entry['kind'], entry['action'], entry['target'], entry['question'])
                          for entry in self.records()],
                         [('manual', 'push', 'dev', 'PUSH-1'), ('manual', 'merge', 'dev', 'PUSH-1')])
        self.assertFalse((self.repo / '.lat' / 'deploy-history.jsonl').exists())
        self.assertIn('- merge dev abc1234：succeeded；人工核准，待決 PUSH-1',
                      self.run_tool('report').stdout)


class CorrectionTests(WriteCase):
    """`record --kind correction` appends a note to an earlier record; nothing is rewritten."""
    ENDED = '22222222-2222-4222-8222-222222222222'

    def setUp(self):
        super().setUp()
        self.log = self.repo / '.lat' / 'preauth-records' / f'{SESSION}-r1.jsonl'
        self.write(self.log, ''.join(json.dumps(entry) + '\n' for entry in (
            dict(kind='auto', action='push', target='dev', commit='ec58a7a7',
                 basis='allow=true global', result='succeeded'),
            dict(kind='auto', action='push', target='dev', commit='2684d51f',
                 basis='preauth check = ask', result='succeeded'),
            dict(kind='manual', action='deploy-prod', commit='2684d51f' + '0' * 32,
                 result='succeeded', question='DEP-1'))))

    def correct(self, *args):
        return self.run_tool('record', '--kind', 'correction', *args)

    def test_the_report_marks_the_corrected_record_and_keeps_the_original(self):
        before = self.log.read_text()
        self.decision('PUSH-032')
        result = self.correct('--commit', 'ec58a7a7', '--note', 'check said ask; pushed anyway')
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.correct('--commit', '2684d51f', '--action', 'push', '--note',
                              'user approved it', '--question', 'PUSH-032')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.log.read_text().startswith(before))
        lines = self.run_tool('report').stdout.splitlines()
        [first] = [line for line in lines if 'ec58a7a7' in line]
        self.assertIn('（已更正：check said ask; pushed anyway，', first)
        [push] = [line for line in lines if line.startswith('- push dev 2684d51f')]
        self.assertIn('（已更正：user approved it；待決 PUSH-032，', push)
        [deploy] = [line for line in lines if line.startswith('- deploy-prod')]
        self.assertNotIn('已更正', deploy)

    def test_a_correction_needs_a_record_of_the_commit_in_that_round(self):
        self.decision('PENDING', status='pending', answer=False)
        for label, args, reason in (
                ('unknown commit', ('--commit', 'deadbeef', '--note', 'x'),
                 'has no record of commit deadbeef'),
                ('another action', ('--commit', 'ec58a7a7', '--action', 'merge', '--note', 'x'),
                 'has no merge record of commit ec58a7a7'),
                ('too short', ('--commit', 'ec58a', '--note', 'x'), 'at least 7'),
                ('no note', ('--commit', 'ec58a7a7', '--note', ' '), 'needs --note'),
                ('unanswered question', ('--commit', 'ec58a7a7', '--note', 'x', '--question',
                                         'PENDING'), 'PENDING status is pending')):
            with self.subTest(label):
                before = self.log.read_text()
                result = self.correct(*args)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(reason, result.stderr)
                self.assertEqual(self.log.read_text(), before)

    def test_session_id_reaches_an_ended_controller_s_round(self):
        self.write(self.sessions / f'{self.ENDED}.json', json.dumps(dict(
            status='ended', history=[{}], hcom_name='pegu',
            decisions_path=str(self.decisions))))
        log = self.log.with_name(f'{self.ENDED}-r2.jsonl')
        self.write(log, json.dumps(dict(kind='auto', action='push', target='dev',
                                        commit='ec58a7a7', basis='b', result='succeeded')) + '\n')
        result = self.correct('--commit', 'ec58a7a7', '--note', 'not pre-authorized',
                              '--session-id', self.ENDED)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([entry['kind'] for entry in map(json.loads, log.read_text().splitlines())],
                         ['auto', 'correction'])
        self.assertIn('（已更正：not pre-authorized，',
                      self.run_tool('report', '--session-id', self.ENDED).stdout)
        result = self.run_tool('record', '--kind', 'bug-intake', '--session-id', self.ENDED)
        self.assertIn(f'session {self.ENDED} is ended', result.stderr)


class ControllerPushHookTests(BranchCase):
    """The global pre-push hook, through real `git push` to a temp bare remote: an active
    controller of this repo pushes only through `do --action push`."""

    def setUp(self):
        super().setUp()
        body = HOOK_SETUP.read_text().split('<!-- global-pre-push -->', 1)[1]
        self.hooks = self.root / 'global-hooks'
        self.write(self.hooks / 'pre-push', body.split('```sh\n', 1)[1].split('```', 1)[0])
        (self.hooks / 'pre-push').chmod(0o755)
        skill = self.root / 'home' / '.agents' / 'skills' / 'lat-legacy'
        skill.mkdir(parents=True)
        (skill / 'scripts').symlink_to(SCRIPT.parent)

    def push(self, cwd=None, **sessions):
        return subprocess.run(self.git_push(self.hooks), capture_output=True, text=True,
                              cwd=cwd or self.repo, env=self.env(**sessions), timeout=120)

    def test_a_controller_s_plain_push_is_refused_with_the_do_command(self):
        for label, sessions in (('Claude', dict(CLAUDE_CODE_SESSION_ID=SESSION)),
                                ('Codex', dict(CODEX_THREAD_ID=SESSION)),
                                ('Codex inside a non-controller Claude',
                                 dict(CLAUDE_CODE_SESSION_ID='someone-else',
                                      CODEX_THREAD_ID=SESSION))):
            with self.subTest(label):
                result = self.push(**sessions)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f'session {SESSION} is an active LAT controller', result.stderr)
                self.assertIn(f'do --action push --branch dev --commit {self.sha[:12]} '
                              '[--question <decision ID>] -- git push origin dev', result.stderr)
                self.assertNotEqual(self.remote_dev(), self.sha)

    def test_the_same_controller_pushes_through_do(self):
        result = self.do('push', command=self.git_push(self.hooks))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.remote_dev(), self.sha)
        self.assertEqual(self.records()[0]['kind'], 'auto')

    def test_a_controller_in_a_linked_worktree_is_refused_too(self):
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'side', str(linked))
        result = self.push(cwd=linked, CLAUDE_CODE_SESSION_ID=SESSION)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('is an active LAT controller', result.stderr)

    def test_others_push_as_before(self):
        cases = (('no session variable', {}, None),
                 ('a session that is not a controller here',
                  dict(CLAUDE_CODE_SESSION_ID='33333333-3333-4333-8333-333333333333'), None),
                 ('an ended controller', dict(CLAUDE_CODE_SESSION_ID=SESSION), 'ended'))
        for label, sessions, status in cases:
            with self.subTest(label):
                git(self.remote, 'update-ref', 'refs/heads/dev', self.before)
                if status:
                    self.session(status=status)
                result = self.push(**sessions)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.remote_dev(), self.sha)
                self.assertEqual(result.stderr, '')

    def test_do_covers_only_the_branch_and_commit_it_checked(self):
        older = git(self.repo, 'rev-parse', 'HEAD~1')
        for label, action, commit, spec, why in (
                ('another branch', 'push', self.sha, ('dev:main',),
                 f'but this pushes {self.sha[:12]} to refs/heads/main'),
                ('a newer commit than checked', 'push', older, ('dev',),
                 f'but this pushes {self.sha[:12]} to refs/heads/dev'),
                ('a merge', 'merge', self.sha, ('dev',),
                 '`do --action merge` does not cover a push')):
            with self.subTest(label):
                result = self.do(action, commit=commit, command=self.git_push(self.hooks, *spec))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(why, result.stderr)
                self.assertNotEqual(self.remote_dev(), self.sha)
                self.assertEqual(self.records()[-1]['result'], 'failed')

    def test_tags_and_deletions_pass_when_they_bring_no_unchecked_commit(self):
        sessions = dict(CLAUDE_CODE_SESSION_ID=SESSION)
        git(self.repo, 'tag', 'v-old', self.before)
        git(self.repo, 'tag', 'v-new', self.sha)
        git(self.repo, 'push', '-q', 'origin', f'{self.before}:refs/heads/old-topic')
        cases = (('a tag on a commit the remote has', ('v-old',), 0, None),
                 ('a tag on an unpushed commit', ('v-new',), 1,
                  'refs/tags/v-new brings 1 commit(s) no remote has'),
                 ('a remote branch deletion', (':old-topic',), 0, None))
        for label, spec, code, why in cases:
            with self.subTest(label):
                result = subprocess.run(self.git_push(self.hooks, *spec), capture_output=True,
                                        text=True, cwd=self.repo, env=self.env(**sessions),
                                        timeout=120)
                self.assertEqual(result.returncode != 0, bool(code), result.stderr)
                if why:
                    self.assertIn(why, result.stderr)
        with self.subTest('the unpushed tag rides along with the `do` push that checked it'):
            result = self.do('push', command=self.git_push(self.hooks, 'dev', 'v-new'))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(git(self.remote, 'rev-parse', 'v-new^{commit}'), self.sha)

    def test_its_own_errors_let_the_push_through_with_a_warning(self):
        self.write(self.sessions / f'{SESSION}.json', '{broken')
        result = self.push(CLAUDE_CODE_SESSION_ID=SESSION)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.remote_dev(), self.sha)
        self.assertIn('warning: could not tell whether an active LAT controller is pushing',
                      result.stderr)

    def test_held_commits_are_still_refused_for_anyone(self):
        self.decision('HOLD-1')
        self.assertEqual(self.run_tool('hold', 'add', '--commit', self.sha, '--decision',
                                       'HOLD-1', '--by', 'orch').returncode, 0)
        result = self.push()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f'{self.sha[:12]} (decision HOLD-1)', result.stderr)


class BranchDoDocsTests(unittest.TestCase):
    def test_the_docs_send_merge_and_push_through_do(self):
        guide = (SCRIPT.parents[1] / 'references/preauth.md').read_text()
        hooks = HOOK_SETUP.read_text().split('## 全域推送前 hook', 1)[1]
        skill = (SCRIPT.parents[1] / 'SKILL.md').read_text()
        self.assertNotIn('以 `&&` 把 `check` 接在動作之前', guide)
        for text in (guide, skill):
            self.assertIn('合併、推送一律用 `do`', text)
        self.assertIn('record --kind correction', guide)
        self.assertIn('--kind manual --action push', guide)
        for words in ('do --action push', '--no-verify', '跨 repo'):
            self.assertIn(words, hooks)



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

    def test_two_names_of_one_commit_are_one_hold_that_one_release_lifts(self):
        self.add(self.held, 'HEAD')
        self.assertEqual(len(self.listed()), 1)
        self.decision('PUSH-1')
        self.assertEqual(self.release('PUSH-1').returncode, 0)
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')

    def test_holds_live_in_the_main_checkout_lat_shared_by_worktrees(self):
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '-b', 'side', str(linked))
        self.add(cwd=linked)
        self.assertTrue(self.holds_file.exists())
        self.assertFalse((linked / '.lat').exists())
        self.assertEqual(self.listed()[0]['commit'], self.held)

    def test_a_push_whose_range_holds_a_commit_asks_and_names_it(self):
        self.commit('fix(lat): later work (#313)', 'c.txt')
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')
        self.add()
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask')
        [reason] = verdict['reasons']
        self.assertIn('held commits', reason)
        self.assertIn(f'{self.held[:12]} (decision HOLD-1)', reason)
        self.assertEqual(verdict['reason_kinds'], ['condition'])

    def test_a_held_commit_of_another_ledgers_ticket_still_asks(self):
        self.write(self.repo / '.lat' / 'ledgers' / 'other-r2.json',
                   json.dumps({'items': [{'ticket': '#500'}]}))
        theirs = self.commit('feat: theirs (#500)', 'c.txt')
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')
        self.add(theirs)
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask')
        [reason] = verdict['reasons']
        self.assertIn('held commits', reason)
        self.assertIn(f'{theirs[:12]} (decision HOLD-1)', reason)
        self.assertEqual(verdict['reason_kinds'], ['condition'])

    def test_a_held_commit_the_remote_already_has_is_not_in_the_range(self):
        self.add()
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.commit('fix(lat): later work (#313)', 'c.txt')
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')

    def test_a_deploy_prod_version_containing_a_held_commit_asks(self):
        self.commit('fix(lat): later work (#313)', 'c.txt')
        self.gate_record()
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')
        self.add()
        verdict = self.check('deploy-prod')
        self.assertEqual(verdict['verdict'], 'ask')
        self.assertIn(f'{self.held[:12]} (decision HOLD-1)', ' '.join(verdict['reasons']))
        self.assertEqual(verdict['reason_kinds'], ['condition'])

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
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')
        self.gate_record()
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')

    def test_an_unreadable_hold_file_makes_the_check_ask(self):
        row = dict(commit=self.held, decision='HOLD-1', by='orch', at='t', released=None)
        for label, text in (
                ('not JSON', '{broken'),
                ('a release without who, why and when',
                 json.dumps({'holds': [dict(row, released='pending')]})),
                ('no released key', json.dumps({'holds': [{k: v for k, v in row.items()
                                                           if k != 'released'}]})),
                ('a short commit ID', json.dumps({'holds': [dict(row, commit=self.held[:12])]}))):
            with self.subTest(label):
                self.write(self.holds_file, text)
                verdict = self.check('push', '--branch', 'dev')
                self.assertEqual(verdict['reason_kinds'], ['error'])
                self.assertIn('preauth-holds.json', verdict['reasons'][0])

    def test_a_held_commit_the_repo_no_longer_has_holds_nothing_back(self):
        row = dict(commit='f' * 40, decision='HOLD-1', by='orch', at='t', released=None)
        self.write(self.holds_file, json.dumps({'holds': [row]}))
        self.gate_record()
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')

    def test_a_held_commit_git_cannot_read_still_asks(self):
        self.commit('fix(lat): later work (#313)', 'c.txt')
        self.gate_record()
        self.add()
        loose = self.repo / '.git' / 'objects' / self.held[:2] / self.held[2:]
        loose.chmod(0o644)
        loose.write_bytes(b'corrupt')
        verdict = self.check('deploy-prod')
        self.assertIn('error', verdict['reason_kinds'])
        self.assertIn(f'contains held commit {self.held[:12]}', ' '.join(verdict['reasons']))

    def test_the_docs_say_when_to_hold_and_that_push_and_deploy_questions_list_holds(self):
        skill = (SCRIPT.parents[1] / 'SKILL.md').read_text()
        pending = skill.split('### 使用者待決事項', 1)[1].split('\n## ', 1)[0]
        guide = (SCRIPT.parents[1] / 'references/preauth.md').read_text()
        holds = guide.split('## 保留不推送的提交', 1)[1].split('\n## ', 1)[0]
        for text in (pending, holds):
            self.assertIn('合併但不推送', text)
            self.assertIn('hold add', text)
            self.assertIn('推送題和部署題', text)

    def global_hook(self):
        """The global pre-push hook from hook-setup.md, reaching this checkout's script through
        a temp HOME laid out like a host install."""
        body = HOOK_SETUP.read_text().split('<!-- global-pre-push -->', 1)[1]
        hooks = self.root / 'global-hooks'
        self.write(hooks / 'pre-push', body.split('```sh\n', 1)[1].split('```', 1)[0])
        (hooks / 'pre-push').chmod(0o755)
        skill = self.root / 'home' / '.agents' / 'skills' / 'lat-legacy'
        skill.mkdir(parents=True)
        (skill / 'scripts').symlink_to(SCRIPT.parent)
        return hooks

    def repo_hook(self, text):
        own = Path(git(self.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
        self.write(own / 'hooks' / 'pre-push', text)
        (own / 'hooks' / 'pre-push').chmod(0o755)
        return own / 'hooks' / 'pre-push'

    def push(self, hooks):
        environment = dict(GIT_ENV, HOME=str(self.root / 'home'), UV_PYTHON=sys.executable)
        return subprocess.run(['git', '-c', f'core.hooksPath={hooks}', '-C', str(self.repo),
                               'push', 'origin', 'dev'], capture_output=True, text=True,
                              env=environment, timeout=120)

    def test_the_global_pre_push_hook_refuses_held_commits_and_still_runs_the_repo_hook(self):
        hooks = self.global_hook()
        stdin_copy = self.root / 'repo-hook-stdin'
        self.repo_hook(f'#!/bin/sh\ncat > {stdin_copy}\nexit 0\n')
        self.add()
        result = self.push(hooks)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f'{self.held[:12]} (decision HOLD-1)', result.stderr)
        self.assertFalse(stdin_copy.exists())
        self.assertNotEqual(git(self.remote, 'rev-parse', 'dev'), self.held)
        self.decision('PUSH-1')
        self.assertEqual(self.release('PUSH-1').returncode, 0)
        result = self.push(hooks)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(git(self.remote, 'rev-parse', 'dev'), self.held)
        self.assertIn(f'refs/heads/dev {self.held} refs/heads/dev', stdin_copy.read_text())

    def test_without_holds_the_global_hook_keeps_the_repo_hook_s_verdict(self):
        hooks = self.global_hook()
        hook = self.repo_hook('#!/bin/sh\necho repo hook says no >&2\nexit 3\n')
        result = self.push(hooks)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('repo hook says no', result.stderr)
        hook.unlink()
        self.assertEqual(self.push(hooks).returncode, 0)


class FormatNameTests(PreauthCase):
    """#888: an `OWNER/REPO#N` whose two names have no lowercase letter is a format name."""

    def setUp(self):
        super().setUp()
        remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(remote))
        git(self.repo, 'remote', 'add', 'origin', str(remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.write(self.global_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        self.session(tickets=('36',))

    def verdict(self, message, expected):
        self.commit(message)
        result = self.check('push', '--branch', 'dev')
        self.assertEqual(result['verdict'], expected, result)
        return ' '.join(result['reasons'])

    def test_format_names_beside_the_real_ticket_are_not_listed(self):
        for i, message in enumerate((
                'fix(sshkey): import Ed25519 PKCS#8 and CRLF keys, hide stderr of a failed '
                'key source (owner/repo#36)',
                'fix: normalize CRLF/PKCS#8 keys (#36)',
                'fix: parse PEM/PKCS#8 input\n\nTCP/IP#1 too (#36)')):
            with self.subTest(message):
                self.verdict(message, 'allow')
                git(self.repo, 'reset', '-q', '--hard', 'origin/dev')

    def test_a_bare_pkcs_name_is_not_a_ticket(self):
        self.assertIn('(no ticket)', self.verdict('fix: parse PKCS#8 keys', 'ask'))

    def test_only_a_format_name_is_still_no_ticket(self):
        reasons = self.verdict('fix: normalize CRLF/PKCS#8 keys', 'ask')
        self.assertIn('(no ticket)', reasons)
        self.assertNotIn('crlf/pkcs', reasons)

    def test_an_explicit_external_ticket_is_still_listed(self):
        self.assertIn('other-owner/some-repo#5',
                      self.verdict('fix: upstream (other-owner/some-repo#5)', 'ask'))

    def test_the_own_tracker_in_capitals_counts_without_a_ledger_repo(self):
        self.write(self.repo / 'docs/agents/issue-tracker.md', 'gh issue view 1 -R own/tracker\n')
        self.verdict('fix: x (OWN/TRACKER#36)', 'allow')

    def test_a_capital_repo_named_by_a_ledger_ticket_counts(self):
        self.session(tickets=('ABC/DEF#9',))
        self.verdict('fix: x (ABC/DEF#9)', 'allow')

    def test_a_capital_repo_on_no_ledger_is_a_format_name(self):
        self.assertIn('(no ticket)', self.verdict('fix: x (ABC/DEF#9)', 'ask'))


class RepoLedgerTicketTests(PreauthCase):
    """A push passes a ticket that is on any work ledger of this repo, not only this round's."""

    def setUp(self):
        super().setUp()
        remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(remote))
        git(self.repo, 'remote', 'add', 'origin', str(remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.write(self.global_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        self.session()
        self.ledgers = self.repo / '.lat' / 'ledgers'

    def other(self, name, *tickets):
        self.write(self.ledgers / name, json.dumps({'items': [{'ticket': t} for t in tickets]}))

    def test_own_and_another_sessions_ticket_allow_and_the_basis_names_the_ledger(self):
        self.other('other-r2.json', '#500')
        self.commit('feat: mine (#313)')
        self.commit('feat: theirs (#500)', 'c.txt')
        result = self.check('push', '--branch', 'dev')
        self.assertEqual(result['verdict'], 'allow', result['reasons'])
        basis = ' '.join(result['basis'])
        self.assertIn('#500 on other-r2.json', basis)
        self.assertNotIn('#313 on', basis)

    def test_a_ticket_only_on_an_ended_controllers_ledger_allows(self):
        self.write(self.ledgers / 'gone-r1.json', json.dumps(
            {'items': [{'ticket': 'ouob-tw/LoopAgentTeams-work#600'}], 'status': 'ended'}))
        self.commit('feat: old (ouob-tw/LoopAgentTeams-work#600)')
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')

    def test_a_ticket_on_no_ledger_asks_and_says_so(self):
        self.other('other-r2.json', '#500')
        self.commit('feat: theirs (#500)')
        sha = self.commit('feat: nowhere (#999)', 'c.txt')
        reasons = self.check('push', '--branch', 'dev')['reasons']
        self.assertEqual(reasons, [
            'unpushed commits with no ticket, or a ticket on no LAT ledger in this repo: '
            f'{sha[:12]} "feat: nowhere (#999)" (#999)'])

    def test_a_ticketless_commit_still_asks(self):
        self.other('other-r2.json', '#500')
        sha = self.commit('chore: by hand')
        reasons = self.check('push', '--branch', 'dev')['reasons']
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(f'{sha[:12]} "chore: by hand" (no ticket)', reasons[0])

    def test_a_bad_ledger_file_is_skipped(self):
        self.write(self.ledgers / 'bad.json', '{not json')
        self.write(self.ledgers / 'list.json', '[1]')
        self.other('other-r2.json', '#500')
        self.commit('feat: theirs (#500)')
        self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')

    def test_another_repos_ticket_with_the_same_number_is_not_matched(self):
        self.other('other-r2.json', 'ouob-tw/LoopAgentTeams-work#500')
        sha = self.commit('feat: theirs (someone/else#500)')
        reasons = self.check('push', '--branch', 'dev')['reasons']
        self.assertEqual(len(reasons), 1, reasons)
        self.assertIn(f'{sha[:12]} "feat: theirs (someone/else#500)"', reasons[0])


class TinyMergeTests(PreauthCase):
    """The merge evidence check of a tiny-lane ticket: hard limits from the card's base commit,
    the dispatched implementer, and the reviewer's four-limit confirmation covering the hints."""

    def setUp(self):
        super().setUp()
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        self.base = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'switch', '-q', '-c', 'fix/7')
        self.card = self.root / 'card.md'
        self.card.write_text(f'- agent：impl\n- base commit：{self.base[:8]}\n')
        self.ledger_file = self.repo / '.lat' / 'ledgers' / 'round.json'

    def change(self, path, lines, message):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(''.join(f'line {n}\n' for n in range(lines)))
        git(self.repo, 'add', path)
        git(self.repo, 'commit', '-q', '-m', message)
        return git(self.repo, 'rev-parse', 'HEAD')

    def ledger(self, confirmed=None, agent='impl', extra=()):
        """The round ledger: one tiny impl row for #7, plus a review with `confirmed` as its
        four-limit confirmation (a list of the hints it addressed) of fix/7 as it is now."""
        self.session()
        size = load_script(REVIEW_SIZE)
        content = size.tiny_check(self.repo, self.base, 'fix/7', 'dev')['content']
        reviews = ([{'id': 1, 'row': 1, 'result': 'clean',
                     'tiny': {'limits': ['one-ticket', 'code-lines', 'no-feature',
                                         'no-format-change'], 'hints': confirmed,
                              'content': content}}]
                   if confirmed is not None else [])
        tiny = {'declared': ['no-feature', 'no-format-change']}
        self.write(self.ledger_file, json.dumps({
            'integration_branch': 'dev', 'orchestrator': 'orch', 'reviews': reviews,
            'items': [{'id': 1, 'ticket': '7', 'stage': 'impl', 'agent': agent,
                       'branch': 'fix/7', 'card': str(self.card), 'tiny': tiny},
                      *({'id': 2 + n, 'ticket': ticket, 'stage': stage, 'tiny': tiny}
                        for n, (ticket, stage) in enumerate(extra))]}))

    def merge(self):
        return self.check('merge', '--branch', 'dev', '--commit', 'fix/7')

    def assert_refused(self, *words):
        verdict = self.merge()
        self.assertEqual((verdict['verdict'], verdict['reason_kinds']), ('ask', ['condition']))
        for text in (*words, 'tiny-lane ticket #7', 'return to the normal flow', 'tiny-off',
                     're-dispatch the ticket as an ordinary one, with QA'):
            self.assertIn(text, verdict['reasons'][0])
        return verdict['reasons'][0]

    def test_format_change_in_an_ordinary_code_file_needs_the_confirmation(self):
        self.change('src/store.py', 4, 'fix: write records as lines (#7)')
        self.ledger()
        reason = self.assert_refused('no reviewer confirmation of the four limits')
        self.assertIn('review-result --row 1 --reviewer <name> --clean --tiny-confirm`', reason)
        self.assertNotIn('hints the confirmation must address', reason, 'no pattern hit')
        self.ledger(confirmed=[])
        self.assertEqual(self.merge()['verdict'], 'allow')

    def test_feature_under_a_fix_commit_needs_the_confirmation(self):
        self.change('src/export.py', 12, 'fix: add an export button (#7)')
        self.ledger()
        self.assert_refused('no reviewer confirmation of the four limits')
        self.ledger(confirmed=[])
        self.assertEqual(self.merge()['verdict'], 'allow')

    def test_shown_hints_must_be_covered_by_the_confirmation(self):
        sha = self.change('db/migrations/0002.sql', 2, 'feat: add a column (#7)')
        self.ledger()
        reason = self.assert_refused(
            'hints the confirmation must address: data/format file db/migrations/0002.sql',
            f'feat commit {sha[:12]} feat: add a column (#7)', '--tiny-hints')
        self.ledger(confirmed=['data/format file db/migrations/0002.sql (pattern *migrations/*)'])
        self.assert_refused('does not cover these hints: feat commit')
        self.ledger(confirmed=['data/format file db/migrations/0002.sql (pattern *migrations/*)',
                               f'feat commit {sha[:12]} feat: add a column (#7)'])
        self.assertEqual(self.merge()['verdict'], 'allow')

    def test_hard_limits_refuse_even_a_confirmed_ticket(self):
        self.change('src/fix.py', 30, 'fix: thirty (#7)')
        self.ledger(confirmed=[])
        self.assertEqual(self.merge()['verdict'], 'allow')
        self.change('src/more.py', 1, 'fix: one more (#7)')
        self.assert_refused('31 added code lines (tests and docs excluded) exceed')
        git(self.repo, 'reset', '-q', '--hard', 'HEAD~1')
        self.ledger(confirmed=[], agent='orch')
        self.assert_refused('ledger row 1 implements the ticket under the orchestrator orch')

    def test_docs_and_tests_only_pass_with_the_confirmation(self):
        self.change('skills/x/SKILL.md', 200, 'docs: rewrite (#7)')
        self.change('tests/test_x.py', 300, 'test: cover (#7)')
        self.ledger(confirmed=[])
        self.assertEqual(self.merge()['verdict'], 'allow')

    def test_a_change_after_the_confirmation_needs_a_new_one(self):
        self.change('src/fix.py', 4, 'fix: small (#7)')
        self.ledger(confirmed=[])
        self.assertEqual(self.merge()['verdict'], 'allow')
        (self.repo / 'src/fix.py').write_text('line 0\nline 1\nline 2\nline  3\n')
        git(self.repo, 'commit', '-q', '-am', 'fix: only whitespace (#7)')
        self.assert_refused('the change differs from what the reviewer confirmed')
        self.ledger(confirmed=[])
        self.change('src/fix.py', 5, 'fix: one more line (#7)')
        self.assert_refused('the change differs from what the reviewer confirmed')

    def test_rows_naming_the_ticket_differently_are_one_ticket(self):
        self.change('src/fix.py', 2, 'fix: small (#7)')
        self.ledger(confirmed=[], extra=[('#7', 'qa-draft'), (' 7 ', 'qa')])
        verdict = self.merge()
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])

    def test_a_merge_check_without_a_resolvable_version_asks(self):
        self.ledger()
        for extra in (('--commit', 'no-such-ref'), ()):
            verdict = self.check('merge', '--branch', 'dev', *extra)
            self.assertEqual((verdict['verdict'], verdict['reason_kinds']), ('ask', ['condition']))
            self.assertIn('give --commit', verdict['reasons'][0])

    def test_a_merge_not_carrying_the_tiny_ticket_is_not_held(self):
        self.ledger()
        git(self.repo, 'switch', '-q', '-c', 'fix/8', 'dev')
        self.change('src/other.py', 50, 'fix: other ticket (#8)')
        verdict = self.check('merge', '--branch', 'dev', '--commit', 'fix/8')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])

    def test_a_merge_of_dev_naming_a_merged_tiny_ticket_does_not_hold_the_branch(self):
        self.change('src/fix.py', 4, 'fix: small (#7)')
        git(self.repo, 'switch', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--no-ff', '-m', 'merge: small fix (#7)', 'fix/7')
        git(self.repo, 'switch', '-q', '-c', 'feat/8', self.base)
        self.change('src/feature.py', 50, 'feat: a feature (#8)')
        git(self.repo, 'merge', '-q', '--no-ff', '-m', 'merge: dev (#7) into feat/8', 'dev')
        self.ledger()
        verdict = self.check('merge', '--branch', 'dev', '--commit', 'feat/8')
        self.assertEqual(verdict['verdict'], 'allow', verdict['reasons'])
        # A commit of the branch's own still names it: checked, and over the limit.
        self.change('src/feature.py', 60, 'fix: and #7 too (#7)')
        reason = self.check('merge', '--branch', 'dev', '--commit', 'feat/8')['reasons'][0]
        self.assertIn('tiny-lane ticket #7', reason)
        self.assertIn('exceed', reason)


if __name__ == '__main__':
    unittest.main()
