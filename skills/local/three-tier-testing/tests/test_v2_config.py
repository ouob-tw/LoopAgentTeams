"""Version 2 of .suite-gate.json, its migration and the map files merged by area
(ouob-tw/LoopAgentTeams-work#1146), through the commands, the hook and the push check."""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_gate  # noqa: E402  (its cases, imported by name, would run here again)

gate, git, rev = test_gate.gate, test_gate.git, test_gate.rev
PROJECT = Path(__file__).resolve().parents[4]
CONVERT = [module for module in gate._modules if module.__name__.endswith('.migrate')][0]


class V2Case(test_gate.PrePushCase):
    def file(self):
        return self.repo / '.suite-gate.json'

    def write(self, registry, message=None):
        self.registry = registry
        self.write_registry()
        if message:
            self.save(message)

    def save(self, message):
        git(self.repo, 'add', '-A')
        self.commit(self.repo, message)
        return rev(self.repo, 'HEAD')

    def ok(self, *args, **kwargs):
        result = self.gate(*args, **kwargs)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def fails(self, *args, **kwargs):
        result = self.gate(*args, **kwargs)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stderr

    def blocked(self, command):
        return test_gate.run_hook(command, self.repo, env=self.env).returncode == 2

    def v2(self, **extra):
        """The project of AffectedCase, written as version 2."""
        old = self.registry['affected']
        return {'version': 2, 'integration_branch': 'main', 'suites': [
            {'cwd': '.', 'command': self.full('root'), 'affected_command': old['commands']['.']},
            {'cwd': 'web', 'command': self.full('web'), 'affected_command': old['commands']['web']}],
            'affected': {'map': old['map'], 'shared': old['shared']}, **extra}


class MigrateTests(V2Case):
    OLD = {
        'suites': ['*make test', '*make test *', 'make web'], 'heavy': ['*make build'],
        'integration_branch': 'main', 'release_flow': {'integration': 'main', 'preview': 'p', 'production': 'x',
                                                       'production_source': True},
        'fingerprint_include': ['.env.test'], 'time_limit_minutes': {'web': 20}, 'tiny_lane': {'format_patterns': []},
        'local_only': {'paths': ['a/**'], 'commands': []}, 'remote_needs': {'web': [{'check': 'true'}]},
        'full_suites': [{'cwd': '.', 'command': 'make test', 'local_only': True},
                        {'cwd': 'web', 'command': 'make web', 'container': False, 'depends_on': ['src/**']}],
        'affected': {'core': ['tests/test_app.py'], 'full_suite_share': 0.5, 'shared': ['deps.lock'],
                     'commands': {'tests': 'run {tests}', 'web': 'web {tests}', 'other': 'other {tests}'},
                     'checks': [{'paths': ['web/**'], 'command': 'true', 'cwd': 'web'}],
                     'map': [{'paths': ['src/app.py'], 'tests': ['tests/test_app.py']}]}}
    NEW = {
        'version': 2, 'integration_branch': 'main',
        'release_flow': {'preview': 'p', 'production': 'x', 'production_source': True},
        'fingerprint_include': ['.env.test'], 'time_limit_minutes': {'web': 20}, 'tiny_lane': {'format_patterns': []},
        'local_only': {'paths': ['a/**'], 'commands': []}, 'remote_needs': {'web': [{'check': 'true'}]},
        'suites': [{'cwd': '.', 'command': 'make test', 'local_only': True, 'hook_patterns': ['*make test', '*make test *'],
                    'affected_command': 'run {tests}', 'affected_cwd': 'tests'},
                   # `timeout 9 make web` was not blocked before, so nothing is derived for it.
                   {'cwd': 'web', 'command': 'make web', 'depends_on': ['src/**'], 'container': False,
                    'derive_hook': False, 'hook_patterns': ['make web'], 'affected_command': 'web {tests}'}],
        'affected': {'core': ['tests/test_app.py'], 'shared': ['deps.lock'],
                     'checks': [{'paths': ['web/**'], 'command': 'true', 'cwd': 'web'}],
                     'map': [{'paths': ['src/app.py'], 'tests': ['tests/test_app.py']}],
                     'commands': {'other': 'other {tests}'}}}  # no suite is left to hold this one

    def test_every_setting_moves_to_its_suite_and_a_second_run_changes_nothing(self):
        self.write(self.OLD, 'old')
        before = self.file().read_bytes()
        shown = self.ok('migrate', '--preview')
        self.assertEqual(json.loads(shown.stdout), self.NEW)
        self.assertIn('heavy was no longer read', shown.stderr)
        self.assertEqual(self.file().read_bytes(), before)
        self.ok('migrate', '--repo', str(self.repo), cwd=self.tmp)
        self.assertEqual(json.loads(self.file().read_text()), self.NEW)
        status = subprocess.run(['git', 'status', '--porcelain'], cwd=self.repo, env=self.env, capture_output=True,
                                text=True).stdout
        self.assertEqual(status, ' M .suite-gate.json\n', 'no backup or temporary file is left')
        after = self.file().read_bytes()
        self.assertIn('already version 2', self.ok('migrate').stdout)
        self.assertEqual(self.file().read_bytes(), after)

    def test_a_registry_git_does_not_hold_or_nobody_could_read_is_left_alone(self):
        self.write(self.OLD)
        for change, text in (({}, 'commit it first'), ({'full_suites': []}, 'full_suites must list'),
                             ({'release_flow': dict(self.OLD['release_flow'], integration='dev')},
                              'release_flow.integration must equal'),
                             ({'version': 3}, 'version 3 is not supported')):
            with self.subTest(text):
                self.write({**self.OLD, **change})
                before = self.file().read_bytes()
                self.assertIn(text, self.fails('migrate'))
                self.assertEqual(self.file().read_bytes(), before)

    def test_a_setting_that_would_read_differently_is_named(self):
        for change, name in (
                (lambda new: new['suites'][0].pop('hook_patterns'), 'hook patterns'),
                (lambda new: new['suites'][0]['hook_patterns'].append('x'), 'hook patterns'),
                (lambda new: new['suites'][1].pop('derive_hook'), 'hook patterns'),
                (lambda new: new['suites'][1].pop('depends_on'), 'full suites'),
                (lambda new: new['suites'][1].pop('container'), 'suite container and local_only'),
                (lambda new: new['suites'][0].pop('affected_cwd'), 'affected'),
                (lambda new: new.pop('fingerprint_include'), 'fingerprint_include'),
                (lambda new: new.pop('remote_needs'), 'remote_needs'),
                (lambda new: new['release_flow'].update(preview='q'), 'release_flow')):
            new = json.loads(json.dumps(self.NEW))
            change(new)
            with self.subTest(name):
                self.assertIn(name, CONVERT.differences(self.OLD, new, self.repo))
        self.assertEqual(CONVERT.differences(self.OLD, self.NEW, self.repo), [])

    def test_a_link_is_never_followed_and_an_edit_git_would_not_show_is_kept(self):
        self.write(self.OLD, 'old')
        outside = self.tmp / 'shared.json'
        self.file().rename(outside)
        before = outside.read_bytes()
        self.file().symlink_to(outside)
        self.save('a tracked link')
        for flags in ((), ('--preview',)):
            self.assertIn('is a symbolic link', self.fails('migrate', *flags))
        self.assertTrue(self.file().is_symlink())
        self.assertEqual(outside.read_bytes(), before)
        self.file().unlink()
        self.write(self.OLD, 'a file again')
        git(self.repo, 'update-index', '--assume-unchanged', '.suite-gate.json')
        self.write(dict(self.OLD, tiny_lane={}))
        edited = self.file().read_bytes()
        self.assertIn('commit it first', self.fails('migrate'))
        self.assertEqual(self.file().read_bytes(), edited)

    def test_map_files_are_not_read_through_a_link_or_from_a_pipe(self):
        folder, outside = self.repo / '.suite-gate.d', self.tmp / 'shared'
        outside.mkdir()
        (outside / 'rule.json').write_text('{"map": []}')
        self.write(self.OLD, 'old')
        before = self.file().read_bytes()

        def refused(text):
            for command in ('migrate', 'compact-map'):
                for flags in ((), ('--preview',)):
                    self.assertIn(text, self.fails(command, *flags))
            self.assertEqual(self.file().read_bytes(), before)
        folder.symlink_to(outside)
        refused('.suite-gate.d is a symbolic link')
        folder.unlink()
        folder.symlink_to(self.tmp / 'gone')
        refused('.suite-gate.d is a symbolic link')
        folder.unlink()
        folder.mkdir()
        (folder / 'rule.json').symlink_to(outside / 'rule.json')
        refused('rule.json is a symbolic link')
        (folder / 'rule.json').unlink()
        os.mkfifo(folder / 'rule.json')  # reading it would wait for a writer that never comes
        refused('rule.json is not a regular file')
        (folder / 'rule.json').unlink()
        self.ok('migrate')

    def test_a_directory_without_an_affected_command_stays_without_one(self):
        old = {'full_suites': [{'cwd': '.', 'command': 'pytest'}, {'cwd': 'web', 'command': 'bun test'}],
               'affected': {'commands': {'.': 'pytest {tests}'}, 'map': [{'paths': ['a'], 'tests': ['web/a']}]}}
        new, _ = CONVERT.converted(old)
        self.assertEqual([s.get('derive_affected') for s in new['suites']], [None, False])
        self.assertEqual(CONVERT.differences(old, new, self.repo), [])
        del new['suites'][1]['derive_affected']
        self.assertEqual(CONVERT.differences(old, new, self.repo), ['affected'])

    def test_this_project_reads_the_same_as_version_2(self):
        text = (PROJECT / '.suite-gate.json').read_text()
        old = gate.parse_registry(text)
        self.assertNotIn('config_error', old)
        if old.get('version') != 2:
            new, _ = CONVERT.converted(old)
            self.assertEqual(CONVERT.differences(old, new, PROJECT), [])

    def test_the_hook_blocks_the_same_commands_before_and_after(self):
        commands = ('make test', 'timeout 9 make test', 'make test -j', 'make web', 'timeout 9 make web', 'make build',
                    'echo make test', "bash -c 'make test'", 'cd web && make web', 'make other')
        self.write(self.OLD, 'old')
        before = [self.blocked(c) for c in commands]
        self.assertEqual(before, [True, True, True, True, False, False, False, True, True, False])
        self.ok('migrate')
        self.assertEqual([self.blocked(c) for c in commands], before)


class ReadTests(V2Case):
    def test_the_hook_patterns_follow_from_the_suite_command(self):
        command = "A=1 bash -c 'make [all]* \"$HOME\"'"
        self.write({'version': 2, 'suites': [{'command': command}, {'command': 'uv run pytest -q'}]})
        for text, blocked in ((command, True), ('uv run pytest -q', True), ('B=2 timeout 5 uv run pytest -q', True),
                              ('uv run pytest -q tests/test_a.py', False), ('echo uv run pytest -q', False),
                              ("bash -c 'make a \"$HOME\"'", False), ('bun test', False)):
            with self.subTest(text):
                self.assertEqual(self.blocked(text), blocked)

    def test_a_derived_pattern_does_not_begin_inside_a_word(self):
        self.write({'version': 2, 'suites': [{'command': 'npm test', 'hook_patterns': ['*just ci']}]})
        for text, blocked in (('npm test', True), ('timeout 5 npm test', True), ('/usr/bin/npm test', True),
                              ('cd web && npm test', True), ("bash -c 'npm test'", True), ('pnpm test', False),
                              ('timeout 5 pnpm test', False), ('xnpm test', False),
                              ('adjust ci', True)):  # a pattern somebody wrote keeps its meaning
            with self.subTest(text):
                self.assertEqual(self.blocked(text), blocked)

    def test_a_broken_entry_leaves_every_guard_in_place(self):
        good = {'command': './verify', 'hook_patterns': ['*just ci']}
        for suites in ([good, {'comand': './check-all'}], [dict(good, contaner=False), {'comand': './check-all'}],
                       [dict(good, hook_patterns='*just ci'), {'comand': './check-all'}]):
            self.write({'version': 2, 'suites': suites})
            for text, blocked in (('./verify', True), ('timeout 5 ./verify', True), ('just ci', True), ('pytest', True),
                                  ('./check-all', True), ('./other', False), ('pytest tests/test_a.py', False)):
                with self.subTest(text, suites=suites):
                    result = test_gate.run_hook(text, self.repo, env=self.env)
                    self.assertEqual(result.returncode == 2, blocked)
                    self.assertIn('.suite-gate.json: suites[', result.stderr)
                    self.assertIn('Until it is fixed', result.stderr)
        self.write({'version': 2, 'suites': [good], 'full_suites': [{'command': './old'}]})
        self.assertTrue(self.blocked('./verify') and self.blocked('./old'))

    def test_affected_commands_follow_from_the_suite_commands(self):
        runner = self.tmp / 'bin/pytest'
        runner.write_text(f'#!/bin/sh\necho "$PWD $*" >> {self.log}\n')
        runner.chmod(0o755)
        (self.tmp / 'bin/vitest').symlink_to(runner)
        registry = self.v2()
        registry['suites'] = [{'command': 'pytest -q tests'}, {'cwd': 'web', 'command': 'vitest run'}]
        self.write(registry, 'v2')
        self.touch('src/util.py')
        self.touch('web/src/page.ts')
        self.ok('affected', '--base', 'HEAD')
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py', 'tests/test_util.py', '-q']),
                                      ('web', ['run', 'tests/page.test.ts'])])
        self.log.unlink()
        registry['suites'][0]['affected_command'] = f'echo "$PWD own {{tests}}" >> {self.log}'
        self.write(registry, 'its own command wins')
        self.touch('src/util.py', 'again')
        self.ok('affected', '--base', 'HEAD')
        self.assertEqual(self.ran(), [('.', ['own', 'tests/test_app.py', 'tests/test_util.py'])])
        registry['suites'] = [{'command': 'make test'}]
        self.write(registry, 'nothing to go by')
        self.assertIn('give the suites affected_command', self.fails('affected', '--base', 'HEAD~1'))

    def test_pytest_runs_every_chosen_file_whatever_options_the_suite_has(self):
        """With the real pytest and pytest-cov, whose bare `--cov` takes a path that follows it."""
        python = self.tmp / 'venv/bin/python'
        made = subprocess.run(f'uv venv -q {self.tmp}/venv && uv pip install -q -p {python} pytest pytest-cov',
                              shell=True, capture_output=True, text=True, timeout=50)
        if made.returncode:
            self.skipTest(f'pytest-cov cannot be installed here: {made.stderr[-200:]}')
        for name in ('app', 'util'):
            self.touch(f'tests/test_{name}.py', f'def test_it():\n    open({str(self.log)!r}, "a").write("{name}\\n")\n')
        for options in ('tests --cov', '--cov', '-ra tests', '--disable-warnings tests', '--cov -q tests/test_app.py'):
            with self.subTest(options):
                _, template = gate.affected_template(f'{python} -m pytest {options}')
                self.log.write_text('')
                command = template.replace('{tests}', 'tests/test_app.py tests/test_util.py')
                done = subprocess.run(command, shell=True, cwd=self.repo, env=self.env, capture_output=True, text=True,
                                      timeout=50)
                self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
                self.assertEqual(self.log.read_text().split(), ['app', 'util'])

    def test_a_suite_with_reporting_options_needs_no_affected_command(self):
        for command in ('pytest -ra tests', 'pytest --disable-warnings tests', 'pytest tests --cov'):
            with self.subTest(command):
                amap = gate.read_map(gate.parse_registry(json.dumps({
                    'version': 2, 'suites': [{'command': command}],
                    'affected': {'map': [{'paths': ['src/*'], 'tests': ['tests/a.py']}]}})))
                self.assertEqual(list(amap['commands']), ['.'])

    def test_what_a_suite_command_becomes_for_chosen_files(self):
        for command, expected in {
                'pytest': ('.', 'pytest {tests}'),
                'A=1 timeout 60 uv run --with "x>=1" pytest tests/unit tests/integration -q -m "not slow" -n 4':
                    ('.', 'A=1 timeout 60 uv run --with "x>=1" pytest {tests} -q -m "not slow" -n 4'),
                'uv run --no-project python -m unittest discover -s tests -v':
                    ('tests', 'uv run --no-project python -m unittest {tests} -v'),
                'python3 -m unittest discover -t . -s tests -p "test_*.py"': ('.', 'python3 -m unittest {tests}'),
                'python -m unittest': ('.', 'python -m unittest {tests}'),
                'bun test --timeout 30000 ./tests': ('.', 'bun test {tests} --timeout 30000'),
                'bunx vitest run --coverage': ('.', 'bunx vitest run {tests} --coverage'),
                'npx jest --ci': ('.', 'npx jest --runTestsByPath {tests} --ci'),
                'pytest tests --cov': ('.', 'pytest {tests} --cov'),
                'pytest --cov src tests': ('.', 'pytest {tests} --cov src'),
                'pytest --cov -k "not slow" tests': ('.', 'pytest {tests} --cov -k "not slow"'),
                'pytest -ra tests': ('.', 'pytest {tests} -ra'),
                'pytest --disable-warnings tests': ('.', 'pytest {tests} --disable-warnings'),
                'pytest -qn 4 -rfE -p no:x tests': ('.', 'pytest {tests} -qn 4 -rfE -p no:x'),
                # What cannot be told for sure is left to an affected_command.
                'make test': None, 'npm test': None, 'playwright test': None, 'go test ./...': None,
                'pytest tests > out.txt': None, 'pytest # all': None, 'cd web && pytest': None, 'pytest | tail': None,
                'pytest $OPTIONS': None, 'pytest --ds settings tests': None, 'pytest --lf': None,
                'uv run --directory tools pytest': None, 'bun test -t name': None, 'bun test -tname': None,
                'vitest watch': None, 'python -m unittest discover -stests': None, 'pytest -- tests': None,
                './env/bin/python -m unittest discover -s tests': None,
                'python -m unittest discover -s ../tests': None}.items():
            with self.subTest(command):
                self.assertEqual(gate.affected_template(command), expected)

    def test_suites_of_one_directory_that_suggest_different_commands_give_none(self):
        def commands(*suites):
            return gate.read_map(gate.parse_registry(json.dumps({'version': 2, 'suites': [
                {'command': c} for c in suites], 'affected': {
                    'commands': {'x': 'x {tests}'}, 'map': [{'paths': ['a'], 'tests': ['b']}]}})))['commands']
        self.assertEqual(commands('pytest tests/unit', 'pytest tests/integration'),
                         {'x': 'x {tests}', '.': 'pytest {tests}'})
        self.assertEqual(commands('pytest', 'bun test'), {'x': 'x {tests}'})

    def test_one_unreadable_suite_command_does_not_block_every_command(self):
        self.write({'version': 2, 'suites': [{'command': 'cat script | sh'}]})
        self.assertFalse(self.blocked('make other'))

    def test_affected_selects_and_runs_the_same_tests(self):
        self.write(self.v2(), 'v2')
        self.touch('src/util.py')
        self.touch('web/src/page.ts')
        self.ok('affected', '--base', 'HEAD')
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py', 'tests/test_util.py']),
                                      ('web', ['tests/page.test.ts'])])
        self.touch('deps.lock')
        self.ok('affected', '--base', 'HEAD')
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])

    def test_a_change_of_an_included_ignored_file_ends_the_reuse(self):
        self.write(self.v2(fingerprint_include=['.env.test']), 'v2')
        env = self.repo / '.env.test'
        runs = []
        for text in ('a', 'a', 'b'):
            env.write_text(text)
            self.ok('run', '--reason', 'x', '--', self.full('root'))
            runs.append(len(self.full_runs()))
        self.assertEqual(runs, [1, 1, 2])

    def test_limits_and_needs_of_a_suite_join_the_top_level_ones(self):
        registry = gate.parse_registry(json.dumps({
            'version': 2, 'time_limit_minutes': 30, 'remote_needs': {'web': ['a']},
            'suites': [{'cwd': 'web/', 'command': 'x', 'time_limit_minutes': 5, 'remote_needs': ['b']}]}))
        self.assertEqual(registry['time_limit_minutes'], {'*': 30, 'web': 5})
        self.assertEqual([n['check'] for n in gate.remote_needs(registry, 'web')], ['a', 'b'])

    def test_a_registry_that_cannot_be_understood_stops_every_check(self):
        good = self.v2()
        root = good['suites'][0]
        for change, text in (
                ({'full_suites': []}, 'full_suites is not part of version 2'),
                ({'suites': ['make']}, 'suites[0] must be'),
                ({'suites': []}, 'suites must list'),
                ({'version': 1}, 'needs "version": 2'),
                ({'version': '2'}, 'version "2" is not supported'),
                ({'suites': [dict(root, afected_command='x')]}, 'unknown keys: afected_command'),
                ({'suites': [dict(root, affected_command='x')]}, 'must contain {tests}'),
                ({'suites': [root, root]}, 'another affected command already runs in .'),
                ({'suites': [dict(root, container='no')]}, 'container must be true or false'),
                ({'suites': [dict(root, time_limit_minutes=0)]}, 'must be minutes above 0')):
            with self.subTest(text):
                self.write({**good, **change}, text)  # `run --registered` reads the commit
                for args in (('affected',), ('run', '--registered', '--purpose', 'release')):
                    self.assertIn(text, self.fails(*args))
        self.assertTrue(self.blocked('pytest'), 'known runners stay blocked meanwhile')

    def test_the_share_is_ignored_with_a_warning_only_with_release_flow(self):
        flow = {'integration': 'main', 'preview': 'p', 'production': 'x'}
        for version in (1, 2):
            registry = self.registry if version == 1 else self.v2()
            affected = dict(registry['affected'], full_suite_share=0.1, core=['tests/test_app.py'])
            for extra, warned in (({}, False), ({'release_flow': flow}, True)):
                with self.subTest(version=version, warned=warned):
                    (self.repo / '.suite-gate.json').write_text(json.dumps({**registry, **extra, 'affected': affected}))
                    result = self.gate('affected', '--base', 'HEAD')
                    self.assertEqual('full_suite_share is deprecated' in result.stderr, warned)
                    amap = gate.read_map(gate.parse_registry(self.file().read_text()))
                    self.assertEqual(amap['share'], None if warned else 0.1)


class MixedCommitTests(V2Case):
    """main moves from a version 1 commit to a version 2 one while the push check compares both."""

    def setUp(self):
        super().setUp()
        git(self.repo, 'switch', '-q', 'main')
        git(self.repo, 'merge', '-q', 'feature')
        self.registry['release_flow'] = {'integration': 'main', 'preview': 'preview', 'production': 'production'}
        self.registry['affected'].update(core=['tests/test_app.py'], shared=['.suite-gate.json'])
        self.write_registry()
        self.old = self.save('version 1')
        git(self.repo, 'push', '-q', 'origin', 'main:production')
        self.assertEqual(self.install().returncode, 0)

    def passes(self):
        self.ok('run', '--registered', '--purpose', 'release')

    def test_both_commits_are_checked_by_their_own_registry_from_either_work_tree(self):
        self.passes()
        self.ok('migrate')
        self.assertNotIn('integration', json.loads(self.file().read_text())['release_flow'])
        new = self.save('version 2')
        for read in (gate.base_registry, gate.release_registry):
            old_one, new_one = read(self.repo, self.old), read(self.repo, new)
            self.assertEqual(gate.read_full_suites(old_one), gate.read_full_suites(new_one))
            self.assertEqual(gate.read_release_flow(old_one), gate.read_release_flow(new_one))
        self.assertEqual(self.push(f'{self.old}:refs/heads/preview').returncode, 0, 'version 1, passed before')
        refused = self.push('main:preview')
        self.assertIn(f"    web: {self.full('web')}", refused.stderr)
        self.passes()
        git(self.repo, 'checkout', '-q', '--detach', self.old)  # a version 1 work tree
        pushed = self.push(f'{new}:refs/heads/preview')
        self.assertEqual(pushed.returncode, 0, pushed.stderr)

    def test_affected_compares_a_version_1_base_with_version_2(self):
        self.ok('migrate')
        self.save('version 2')
        summary = self.ok('affected', '--base', self.old, '--purpose', 'pre-merge')
        self.assertIn('pre-merge summary', summary.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])], 'the core test covers the shared registry')

    def test_a_release_flow_naming_another_branch_refuses_every_branch_push(self):
        self.ok('migrate')
        registry = json.loads(self.file().read_text())
        registry['release_flow']['integration'] = 'dev'
        self.write(registry, 'conflict')
        for ref in ('main:preview', 'main:main'):
            self.assertIn('release_flow.integration must equal integration_branch', self.push(ref).stderr)

    def test_a_commit_whose_registry_cannot_be_understood_is_not_released(self):
        self.ok('migrate')
        registry = json.loads(self.file().read_text())
        registry['suites'][0]['comand'] = 'x'
        self.write(registry, 'broken')
        self.assertIn('unknown keys: comand', self.push('main:preview').stderr)


class CompactMapTests(V2Case):
    def setUp(self):
        super().setUp()
        folder = self.repo / '.suite-gate.d'
        folder.mkdir()
        for n in range(25):
            area = ('src', 'web/src', 'web/lib', 'docs')[n % 4]
            self.touch(f'{area}/f{n}.txt')
            rules = [{'paths': [f'{area}/f{n}.txt', f'{area}/g{n}/**'], 'tests': ['tests/test_util.py']},
                     {'paths': ['README.md'], 'tests': ['tests/test_app.py']}]
            (folder / f'topic-{n}.json').write_text(json.dumps({'map': rules}))
        self.folder = folder
        self.save('many map files')

    def files(self):
        return {p.name: json.loads(p.read_text())['map'] for p in self.folder.iterdir()}

    def selection(self):
        return CONVERT.selection(self.repo, gate.read_map(gate.load_registry(self.repo)))[:2]

    def test_many_files_become_a_few_sorted_ones_that_select_the_same(self):
        before, old = self.selection(), self.files()
        self.assertEqual(before[0]['tests/test_util.py'].count('docs/f3.txt matches docs/f3.txt'), 1)
        self.assertIn('25 map files to', self.ok('compact-map', '--preview').stdout)
        self.assertEqual(self.files(), old)
        self.ok('compact-map')
        new = self.files()
        self.assertLessEqual(len(new), 15)
        self.assertEqual(self.selection(), before)
        rules = [json.dumps(rule) for listed in new.values() for rule in listed]
        self.assertEqual((len(rules), len(set(rules))), (26, 26), 'the repeated rule is kept once')
        self.assertEqual({'docs.json', 'project.json', 'src.json'} - set(new), set())
        for name, listed in new.items():
            self.assertEqual(listed, sorted(listed, key=lambda rule: rule['paths']), name)
        self.save('compact')
        self.assertIn('No changes', self.ok('compact-map').stdout)
        self.assertEqual(self.files(), new)

    def test_more_than_20_files_are_reminded_of_when_the_registry_is_loaded(self):
        reminder = '.suite-gate.d has 25 map files (more than 20)'
        self.assertEqual(self.gate('affected', '--base', 'HEAD').stderr.count(reminder), 1)
        for n in range(5):
            (self.folder / f'topic-{n}.json').unlink()
        self.assertNotIn('map files (more than', self.gate('affected', '--base', 'HEAD').stderr)

    def test_files_behind_a_link_are_neither_replaced_nor_deleted(self):
        outside = self.tmp / 'shared'
        self.folder.rename(outside)
        before = {p.name: p.read_bytes() for p in outside.iterdir()}
        self.folder.symlink_to(outside)
        self.save('a tracked link to the folder')
        self.assertIn('.suite-gate.d is a symbolic link', self.fails('compact-map'))
        self.assertTrue(self.folder.is_symlink())
        self.assertEqual({p.name: p.read_bytes() for p in outside.iterdir()}, before)
        self.folder.unlink()
        self.folder.mkdir()
        for name, content in before.items():
            (self.folder / name).write_bytes(content)
        linked = self.folder / 'topic-3.json'
        linked.unlink()
        linked.symlink_to(outside / 'topic-3.json')
        self.save('one tracked link')
        self.assertIn('topic-3.json is a symbolic link', self.fails('compact-map'))
        self.assertEqual(len(self.files()), 25)
        self.assertEqual({p.name: p.read_bytes() for p in outside.iterdir()}, before)

    def test_an_ignored_or_hidden_edit_stops_the_merge(self):
        (self.repo / '.gitignore').write_text('.suite-gate.d/new.json\n')
        self.save('ignore')
        new = self.folder / 'new.json'
        new.write_text((self.folder / 'topic-1.json').read_text())
        self.assertIn('new.json is not in HEAD', self.fails('compact-map'))
        new.unlink()
        git(self.repo, 'update-index', '--skip-worktree', '.suite-gate.d/topic-2.json')
        (self.folder / 'topic-2.json').write_text('{"map": []}')
        self.assertIn('topic-2.json is not in HEAD', self.fails('compact-map'))
        self.assertEqual(len(self.files()), 25)

    def test_nothing_is_lost_to_a_merge(self):
        extra = self.folder / 'topic-1.json'
        original = extra.read_text()
        extra.write_text(json.dumps({'map': [], 'note': 'why'}))
        self.assertIn('also holds note', self.fails('compact-map'))
        extra.write_text(original)
        (self.folder / 'new.json').write_text(original)
        old = self.files()
        self.assertIn('commit it first', self.fails('compact-map'))
        self.assertEqual(self.files(), old)


if __name__ == '__main__':
    unittest.main()
