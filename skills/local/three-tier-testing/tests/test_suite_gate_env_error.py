"""npm projects are prepared with `npm ci` in a clean checkout, and a run that fails because
the environment lacks a program (exit 127 or the environment signs) or whose directory
cannot be prepared is shown as an environment error, not a test failure."""
import json
import sys
import unittest
from pathlib import Path

# Run by file path (the affected template) as well as by discover.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_suite_gate_post_merge as pm  # noqa: E402  (not its tests: a module)
from test_suite_gate import AffectedCase, PreCommitCase, gate, git  # noqa: E402
from test_suite_gate_rerun import RerunCase  # noqa: E402

ENV = '環境錯誤 (environment error)'
MISSING = 'vitest-not-installed'  # a program no host has
LOCKFILES = {'bun.lock': '{}\n',
             'package-lock.json': '{"name": "web", "version": "1.0.0", "lockfileVersion": 3, '
                                  '"requires": true, "packages": {"": {"name": "web", '
                                  '"version": "1.0.0"}}}\n'}


class MissingProgramTests(unittest.TestCase):
    def test_the_program_is_read_from_each_shells_message(self):
        lines = {'sh: 1: vitest: not found': 'vitest',
                 'bash: line 1: vitest: command not found': 'vitest',
                 'bash: vitest: command not found': 'vitest',
                 'zsh: command not found: vitest': 'vitest',
                 'bash: vitest：指令找不到': 'vitest',
                 './run.sh: 3: cargo: not found': 'cargo'}
        for line, program in lines.items():
            with self.subTest(line=line):
                self.assertEqual(gate.missing_programs([line]), [program])

    def test_own_messages_have_their_own_budget_and_quoted_words_are_not_one(self):
        scan = gate.EnvScan()
        lines = ['note: command not found is printed when a tool is missing',
                 'tip: "command not found" means PATH lacks it',
                 'see the command not found section',
                 "    self.assertIn('sh: 1: x: not found', out)",
                 "AssertionError: 'command not found' not found in 'output'",
                 'AssertionError: False is not true : command not found should be shown',
                 'E       AssertionError: command not found missing',
                 '/bin/sh: 1: converter: not found']
        scan.add('err', ('\n'.join(lines) + '\n').encode())
        self.assertEqual(len(scan.signs(1)), 3)
        self.assertEqual(scan.signs(1, own_only=True),
                         ['note: command not found is printed when a tool is missing',
                          'see the command not found section',
                          '/bin/sh: 1: converter: not found'])

    def test_without_a_named_program_the_text_shows_the_signs(self):
        self.assertEqual(gate.env_error_text(gate.env_error(['exit 127'])),
                         f'{ENV}: exit 127 (a program the command runs was not found)')
        self.assertEqual(gate.env_error_text(gate.env_error(['sh: 1: vitest: not found'])),
                         f'{ENV}: missing program vitest (not found)')


class NpmPrepareTests(AffectedCase):
    post_merge = pm.PostMergeTests.post_merge
    summary = pm.PostMergeTests.summary
    merge = pm.PostMergeTests.merge
    checkouts_left = pm.PostMergeTests.checkouts_left

    def fake(self, name, code, say=''):
        """A `name` first on PATH that logs where and how it ran and writes say to stderr;
        `npm` refuses anything but `ci` in a directory with package.json and
        package-lock.json, and when it passes leaves node_modules behind, as the real one
        does."""
        path = self.tmp / 'bin' / name
        strict = ('[ "$*" = ci ] && [ -f package.json ] && [ -f package-lock.json ] || '
                  '{ echo "npm: bad call" >&2; exit 64; }\n') if name == 'npm' else ''
        path.write_text(f'#!/bin/sh\necho "$PWD $*" >> {self.tmp / name}.log\n' + strict
                        + (f'echo "{say}" >&2\n' if say else '')
                        + ('mkdir -p node_modules\n' if code == 0 else '')
                        + f'exit {code}\n')
        path.chmod(0o755)

    def logged(self, name):
        log = self.tmp / f'{name}.log'
        return log.read_text().splitlines() if log.exists() else []

    def lock(self, *names):
        """Commit lockfiles in web, mapped to no tests."""
        self.registry['affected']['map'].append(
            {'paths': [f'web/{n}' for n in names] + ['web/package.json'], 'tests': []})
        self.write_registry()
        for name in names:
            self.touch(f'web/{name}', LOCKFILES[name])
        if 'package-lock.json' in names:
            self.touch('web/package.json', '{"name": "web", "version": "1.0.0"}\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'web lockfiles')

    def needs_node_modules(self):
        """web's tests exit 127 without node_modules, as `npm test` without vitest does."""
        self.registry['affected']['commands']['web'] = (
            f'if test -d node_modules; then echo "$PWD {{tests}}" >> {self.log}; '
            f'else {MISSING}; fi')
        self.write_registry()

    def test_a_package_lock_is_npm_ci_installed_in_the_clean_checkout_before_the_tests(self):
        self.lock('package-lock.json')
        self.needs_node_modules()
        self.fake('npm', 0)
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 0, result.stderr)
        (line,) = self.logged('npm')
        where, args = line.split(' ', 1)
        self.assertEqual((Path(where).name, Path(where).parent.parent), ('web', self.state /
                                                                         'checkouts'))
        self.assertEqual(args, 'ci')
        self.assertIn('npm ci', result.stderr)
        self.assertEqual([tests for _, tests in self.ran()], [['tests/page.test.ts']])
        self.assertTrue(self.summary()['passed'])
        self.assertEqual(self.checkouts_left(), ([], []))

    def test_a_bun_lockfile_still_decides_over_a_package_lock(self):
        self.lock('bun.lock', 'package-lock.json')
        self.fake('bun', 0)
        self.fake('npm', 0)
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([line.split(' ', 1)[1] for line in self.logged('bun')],
                         ['install --frozen-lockfile'])
        self.assertEqual(self.logged('npm'), [])
        self.assertEqual(gate.prepare_tools(self.repo / 'web'), ['bun'])

    def test_a_failed_npm_ci_is_an_environment_error_group_that_fails_the_summary(self):
        self.lock('package-lock.json')
        self.fake('npm', 1)
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(f'not run: {ENV}: preparing web failed (npm ci exited 1; full output: ',
                      result.stderr)
        self.assertNotIn(': FAILED', result.stderr)
        self.assertIn(f'not passed: {ENV}, not a test failure', result.stderr)
        summary = self.summary()
        self.assertEqual((summary['passed'], summary['exit_code']), (False, 1))
        (group,) = summary['groups']
        self.assertEqual((group['dir'], group['exit_code']), ('web', 2))
        self.assertTrue(group['not_run'].startswith(
            f'{ENV}: preparing the directory failed (npm ci exited 1; full output: '))
        status = self.gate('status').stdout
        self.assertIn(f"{ENV} (post-merge summary: 1 group(s) not run: {ENV})  run "
                      f"{summary['run_id'][:12]}", status)
        self.assertIn(f"affected in web: not run ({group['not_run']})", status)

    def test_a_program_the_install_misses_is_named_and_its_output_kept(self):
        self.lock('package-lock.json')
        self.fake('npm', 127, 'sh: 1: node-gyp: not found')
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('sh: 1: node-gyp: not found', result.stderr, 'its output is shown')
        self.assertIn(f'not passed: {ENV}, not a test failure (missing program node-gyp)',
                      result.stderr)
        (group,) = self.summary()['groups']
        self.assertRegex(group['not_run'], r'^環境錯誤 \(environment error\): preparing the '
                         r'directory failed \(npm ci exited 127; missing program node-gyp \(not '
                         r'found\); full output: (\S+\.log)\)$')
        kept = Path(group['not_run'].rsplit('full output: ', 1)[1][:-1])
        self.assertEqual(kept.parent, self.state / 'failures')
        lines = kept.read_text().splitlines()
        self.assertTrue(lines[0].startswith(f'[{ENV}: preparing '), lines[0])
        self.assertIn('missing program node-gyp (not found)', lines[0])
        self.assertIn('sh: 1: node-gyp: not found', lines)
        self.assertEqual(self.checkouts_left(), ([], []), 'kept after the checkout is gone')
        status = self.gate('status').stdout
        self.assertIn(f'{ENV} (post-merge summary: 1 group(s) not run: {ENV} (missing program '
                      'node-gyp))', status)

    def test_a_missing_program_is_an_environment_error_everywhere_it_is_shown(self):
        self.needs_node_modules()  # no lockfile, so nothing installs node_modules
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 127, result.stderr)
        what = f'{ENV}: missing program {MISSING} (not found)'
        self.assertIn(f'{what}: the tests did not run to a result; this is not a test failure, '
                      'and the run does not pass (exit 127)', result.stderr)
        self.assertIn('recorded exit 127', result.stderr)
        self.assertIn(f'as {ENV}', result.stderr)
        self.assertIn(f'post-merge summary: affected in web not run: {what}', result.stderr)
        self.assertIn(f'not passed: {ENV}, not a test failure (missing program {MISSING})',
                      result.stderr)
        self.assertNotIn(': FAILED', result.stderr)
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual((record['exit_code'], record['reusable'], record['env_error']['missing']),
                         (127, False, [MISSING]))
        self.assertEqual(record['rerun'], {'skipped': f'{ENV}: the tests did not run to a result'},
                         'the failed tests are not rerun')
        first = Path(record['failure_output']['path']).read_text().splitlines()[0]
        self.assertTrue(first.startswith(f'[{what}; exit 127, the tests did not run to a result: '
                                         'not a test failure'), first)
        summary = self.summary()
        self.assertEqual((summary['passed'], summary['exit_code']), (False, 1))
        (group,) = summary['groups']
        self.assertEqual((group['exit_code'], group['not_run']), (127, what))
        status = self.gate('status').stdout
        self.assertIn(f"{ENV} (post-merge summary: 1 group(s) not run: {ENV} (missing program "
                      f"{MISSING}))", status)
        self.assertIn(f'affected in web: not run ({what})', status)
        self.assertIn(f'{what}, exit 127, not a test failure (affected tests)', status)
        self.assertNotIn('FAIL', status)
        self.assertEqual(json.loads(self.gate('status', '--json').stdout)['records'][-1],
                         summary)

    def test_a_real_failure_beside_an_environment_error_still_says_fail(self):
        self.needs_node_modules()
        self.registry['affected']['commands']['.'] = 'true {tests}; exit 3'
        self.write_registry()
        self.merge('src/app.py', 'web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn(': FAILED', result.stderr)
        summary = self.summary()
        self.assertEqual([(g['dir'], g['exit_code'], bool(g['not_run']))
                          for g in summary['groups']], [('.', 3, False), ('web', 127, True)])
        status = self.gate('status').stdout
        self.assertIn(f'FAIL (post-merge summary: 1 group(s) not run: {ENV} (missing program '
                      f'{MISSING}))', status)
        self.assertIn('affected in .: FAIL exit 3', status)

    def test_an_ordinary_failure_is_not_an_environment_error(self):
        self.registry['affected']['commands']['web'] = 'echo "1 failed" >&2; true {tests}; exit 1'
        self.write_registry()
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotIn(ENV, result.stderr)
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertNotIn('env_error', record)
        self.assertIsNone(self.summary()['groups'][0]['not_run'])

    def test_a_failing_assertion_about_the_same_words_is_a_test_failure(self):
        self.registry['affected']['commands']['.'] = f'{sys.executable} -m unittest {{tests}}'
        self.write_registry()
        self.touch('tests/test_app.py', 'import unittest\n\n\nclass T(unittest.TestCase):\n'
                   '    def test_message(self):\n'
                   "        self.assertIn('command not found', 'unexpected output')\n")
        self.merge('src/app.py')
        result = self.post_merge()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("AssertionError: 'command not found' not found", result.stderr)
        self.assertNotIn(ENV, result.stderr)
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertNotIn('env_error', record)
        self.assertIsNone(self.summary()['groups'][0]['not_run'])
        self.assertIn('affected in .: FAIL exit 1', self.gate('status').stdout)


    def test_a_shell_diagnostic_under_a_named_test_error_is_an_environment_error(self):
        self.registry['affected']['commands']['.'] = f'{sys.executable} -m unittest {{tests}}'
        self.write_registry()
        self.touch('tests/test_app.py', 'import subprocess\nimport unittest\n\n\n'
                   'class T(unittest.TestCase):\n'
                   '    def test_convert(self):\n'
                   f"        subprocess.run('{MISSING}', shell=True, check=True)\n")
        self.merge('src/app.py')
        result = self.post_merge()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('ERROR: test_convert', result.stderr, 'unittest names the test')
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual(record['env_error']['missing'], [MISSING])
        (group,) = self.summary()['groups']
        self.assertEqual(group['not_run'], f'{ENV}: missing program {MISSING} (not found)')
        self.assertIn(f'affected in .: not run ({ENV}', self.gate('status').stdout)

    def test_an_assertion_message_with_the_words_is_a_test_failure(self):
        self.registry['affected']['commands']['.'] = f'{sys.executable} -m unittest {{tests}}'
        self.write_registry()
        self.touch('tests/test_app.py', 'import unittest\n\n\nclass T(unittest.TestCase):\n'
                   '    def test_copy(self):\n'
                   "        self.assertTrue('command not found' in 'other output', "
                   "'command not found should be shown in the error output')\n")
        self.merge('src/app.py')
        result = self.post_merge()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('AssertionError: False is not true : command not found should be shown',
                      result.stderr)
        self.assertNotIn(ENV, result.stderr)
        self.assertIsNone(self.summary()['groups'][0]['not_run'])

    def test_a_tools_own_message_under_a_named_test_error_is_an_environment_error(self):
        self.registry['affected']['commands']['.'] = f'{sys.executable} -m unittest {{tests}}'
        self.write_registry()
        message = 'error: No interpreter found for Python 3.88 in managed installations'
        self.touch('tests/test_app.py', 'import subprocess\nimport sys\nimport unittest\n\n\n'
                   'class T(unittest.TestCase):\n'
                   '    def test_tool(self):\n'
                   f"        subprocess.run(['sh', '-c', 'echo \"{message}\" >&2; exit 2'], "
                   'check=True)\n')
        self.merge('src/app.py')
        result = self.post_merge()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('ERROR: test_tool', result.stderr, 'unittest names the test')
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual(record['env_error']['signs'], [message])
        self.assertTrue(self.summary()['groups'][0]['not_run'].startswith(f'{ENV}: {message}'))

    def test_a_missing_installer_is_named_and_kept_in_a_failure_file(self):
        self.lock('package-lock.json')
        (self.tmp / 'bin/npm').unlink(missing_ok=True)
        self.env['PATH'] = ':'.join(d for d in self.env['PATH'].split(':')
                                    if not (Path(d) / 'npm').exists())
        self.merge('web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 2, result.stderr)
        (group,) = self.summary()['groups']
        self.assertTrue(group['not_run'].startswith(
            f'{ENV}: preparing the directory failed (npm ci could not start: missing program '
            'npm (not found); '), group['not_run'])
        kept = Path(group['not_run'].rsplit('full output: ', 1)[1][:-1])
        self.assertTrue(kept.read_text().startswith(f'[{ENV}: preparing '))
        self.assertIn(f'{ENV} (post-merge summary: 1 group(s) not run: {ENV} (missing program '
                      'npm))', self.gate('status').stdout)


class RerunEnvErrorTests(RerunCase):
    """A bun group whose first run reports failed tests (fixtures/rerun/bun-fail.txt)."""

    def post_merge_batch(self):
        self.project({'web': 'bun test {tests}'}, RerunCase.BUN_FILES)
        reg = json.loads((self.repo / '.suite-gate.json').read_text())
        reg['affected']['map'] = [{'paths': ['web/src/**'], 'tests': ['web/tests/**']}]
        (self.repo / '.suite-gate.json').write_text(json.dumps(reg))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'map web')
        git(self.repo, 'checkout', '-qb', 'feature')
        (self.repo / 'web/src').mkdir()
        (self.repo / 'web/src/page.ts').write_text('changed\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'batch')
        return self.gate('affected', '--base', 'main', '--purpose', 'post-merge')

    def test_exit_127_after_named_failures_is_not_rerun_into_a_pass(self):
        self.plan('bun', ('bun-fail.txt', 127), ('bun-pass.txt', 0))
        result = self.post_merge_batch()
        self.assertEqual(result.returncode, 127, result.stderr)
        group, summary = self.records()
        self.assertEqual((group['exit_code'], group['env_error']['signs']), (127, ['exit 127']))
        self.assertEqual(group['rerun'],
                         {'skipped': f'{ENV}: the tests did not run to a result'})
        self.assertEqual(len(self.calls()), 1, 'not rerun')
        self.assertFalse(summary['passed'])
        self.assertTrue(summary['groups'][0]['not_run'].startswith(ENV))

    def test_a_rerun_that_misses_a_program_keeps_the_first_runs_test_failure(self):
        self.plan('bun', ('bun-fail.txt', 1), ('env-missing.txt', 127))
        result = self.post_merge_batch()
        self.assertEqual(result.returncode, 127, result.stderr)
        group, summary = self.records()
        self.assertEqual((group['rerun']['first_exit_code'], group['exit_code']), (1, 127))
        self.assertEqual(group['env_error']['missing'], ['vitest'])
        what = (f'{ENV} on the failed-test rerun: missing program vitest (not found); the first '
                'run failed its tests (exit 1)')
        (one,) = summary['groups']
        self.assertEqual((one['not_run'], one['rerun_blocked']), (None, what),
                         'a test failure, not a group that did not run')
        self.assertIn(f'the rerun hit an {ENV} (exit 127; sh: 1: vitest: not found): it did not '
                      "rerun the tests to a result, so the first run's test failures stand",
                      result.stderr)
        self.assertNotIn('the rerun failed too', result.stderr)
        self.assertIn(f"summary {summary['run_id'][:12]}: FAILED", result.stderr)
        self.assertIn(f'post-merge summary: affected in web FAILED its tests (exit 127): {what}',
                      result.stderr)
        lines = Path(group['failure_output']['path']).read_text().splitlines()
        self.assertTrue(lines[0].startswith('[First run: its tests failed (exit 1); this is its '
                                            'output. The failed-test rerun then hit '
                                            f'{ENV}: missing program vitest (not found) '
                                            '(exit 127)'), lines[0])
        self.assertIn('Rerun signs: sh: 1: vitest: not found]', lines[0])
        self.assertNotIn(ENV, '\n'.join(lines[1:]), "the rest is the first run's own output")
        status = self.gate('status').stdout
        self.assertIn(f'FAIL (post-merge summary: 1 group(s) failed, rerun hit an {ENV} '
                      '(missing program vitest))', status)
        self.assertIn(f'affected in web: FAIL exit 127: {what}', status)
        self.assertIn(f'FAIL exit 127 (affected tests): {what}', status)
        self.assertNotIn('not a test failure', status)
        self.assertNotIn('not run', status)


class PreCommitEnvErrorTests(PreCommitCase):
    def test_a_directory_that_cannot_be_prepared_is_not_listed_as_failed_tests(self):
        self.registry['affected']['map'].append({'paths': ['web/package*.json'],
                                                 'tests': []})
        self.write_registry()
        self.touch('web/package-lock.json', LOCKFILES['package-lock.json'])
        self.touch('web/package.json', '{"name": "web", "version": "1.0.0"}\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'web lockfile')
        NpmPrepareTests.fake(self, 'npm', 1)
        self.touch('tests/test_app.py', 'FAIL staged\n')
        self.touch('web/src/page.ts', 'changed\n')
        git(self.repo, 'add', '-A')
        refused = self.git_commit()
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('commit refused: these failed on the staged content:\n'
                      'suite-gate:   .: tests/test_app.py\n', refused.stderr)
        self.assertIn(f'commit refused: these did not run on the staged content ({ENV}, not a '
                      'test failure):\nsuite-gate:   web: web/tests/page.test.ts -- '
                      f'{ENV}: preparing the directory failed (npm ci exited 1; full output: ',
                      refused.stderr)
        failed = refused.stderr.split('these failed')[1].split('these did not run')[0]
        self.assertNotIn('web', failed)
        self.assertIn('Fix them, stage the fix and commit again. Install what is missing (or '
                      'fix the command) and commit again.', refused.stderr)
        self.assertNotIn(f'the tests in the work tree: cd {self.repo / "web"}', refused.stderr)


if __name__ == '__main__':
    unittest.main()
