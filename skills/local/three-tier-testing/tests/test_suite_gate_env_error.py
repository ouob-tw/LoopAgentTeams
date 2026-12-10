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
from test_suite_gate import AffectedCase, gate, git  # noqa: E402

ENV = '環境錯誤 (environment error)'
MISSING = 'vitest-not-installed'  # a program no host has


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

    def fake(self, name, code):
        """A `name` first on PATH that logs where and how it ran; `npm ci` that passes also
        leaves node_modules behind, as the real one does."""
        path = self.tmp / 'bin' / name
        path.write_text(f'#!/bin/sh\necho "$PWD $*" >> {self.tmp / name}.log\n'
                        + ('mkdir -p node_modules\n' if code == 0 else '')
                        + f'exit {code}\n')
        path.chmod(0o755)

    def logged(self, name):
        log = self.tmp / f'{name}.log'
        return log.read_text().splitlines() if log.exists() else []

    def lock(self, *names):
        """Commit lockfiles in web, mapped to no tests."""
        self.registry['affected']['map'].append(
            {'paths': [f'web/{n}' for n in names], 'tests': []})
        self.write_registry()
        for name in names:
            self.touch(f'web/{name}', '{}\n')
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
        self.assertIn(f'not run: {ENV}: preparing web failed (npm ci exited 1)', result.stderr)
        self.assertNotIn(': FAILED', result.stderr)
        self.assertIn(f'not passed: {ENV}, not a test failure', result.stderr)
        summary = self.summary()
        self.assertEqual((summary['passed'], summary['exit_code']), (False, 1))
        (group,) = summary['groups']
        self.assertEqual((group['dir'], group['exit_code'], group['not_run']),
                         ('web', 2, f'{ENV}: preparing the directory failed (npm ci exited 1)'))
        status = self.gate('status').stdout
        self.assertIn(f"{ENV} (post-merge summary: 1 group(s) not run: {ENV})  run "
                      f"{summary['run_id'][:12]}", status)
        self.assertIn(f'affected in web: not run ({ENV}: preparing the directory failed (npm ci '
                      'exited 1))', status)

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
        self.assertIn(f'not passed: {ENV}, not a test failure', result.stderr)
        self.assertNotIn(': FAILED', result.stderr)
        (record,) = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual((record['exit_code'], record['reusable'], record['env_error']['missing']),
                         (127, False, [MISSING]))
        first = Path(record['failure_output']['path']).read_text().splitlines()[0]
        self.assertTrue(first.startswith(f'[{what}; exit 127, the tests did not run to a result: '
                                         'not a test failure'), first)
        summary = self.summary()
        self.assertEqual((summary['passed'], summary['exit_code']), (False, 1))
        (group,) = summary['groups']
        self.assertEqual((group['exit_code'], group['not_run']), (127, what))
        status = self.gate('status').stdout
        self.assertIn(f"{ENV} (post-merge summary: 1 group(s) not run: {ENV})", status)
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
        self.assertIn(f'FAIL (post-merge summary: 1 group(s) not run: {ENV})', status)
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


if __name__ == '__main__':
    unittest.main()
