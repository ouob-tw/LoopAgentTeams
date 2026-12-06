"""A run on another host that fails with signs the host lacks something (exit code 127, a
shell finding no such command, uv finding no build of a package or not the Python asked
for) is no result: the same command runs again on this host, whose result counts, and only
a pass here makes it that host's gap. Every entry point (run, affected, light) does this.
The other hosts are directories under remotes/ reached through the fake `ssh` (see
GateCase.install_fake_ssh); no test reaches a real host or the real config."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_suite_gate import GateCase, git  # noqa: E402
from test_suite_gate_remote import RemoteMixin  # noqa: E402
from test_suite_gate_remote_entry import AffectedRemoteCase  # noqa: E402

# What the shells and uv print, as seen in the gate's failure files.
SIGNS = {
    'exit 127': ('echo "starting"', 127),
    'bash (Chinese locale)': ("echo '/usr/bin/bash: 列 1: cargo：指令找不到' >&2", 1),
    'bash': ("echo 'bash: line 1: cargo: command not found' >&2", 2),
    'dash after a prefix': ("echo '[WebServer] /bin/sh: 1: /home/u/.bun/bin/bun: not found' >&2",
                            1),
    'uv: no wheel': (
        "echo 'error: Distribution `torch==2.8.0 @ registry+https://download.pytorch.org/whl/cpu`"
        " can'\"'\"'t be installed because it doesn'\"'\"'t have a source distribution or wheel"
        " for the current platform' >&2", 1),
    'uv: no Python': ("echo 'error: No interpreter found for Python 3.13 in virtual "
                      "environments, managed installations, or search path' >&2", 2),
    'older uv: no CPython': ("echo 'error: No interpreter found for CPython 3.77 in managed "
                             "installations or search path' >&2", 2),
    'uv: unusable Python': ("echo 'error: Failed to inspect Python interpreter from first "
                            "executable in the search path at `/usr/bin/python3`' >&2", 2),
}


class RerunHereMixin(RemoteMixin):
    def where(self, there, here):
        """A command running `there` on any other host and `here` on this one. Before it
        ends there it frees this host (as unbrake_here()), so the run here starts at once."""
        free = self.tmp / 'proc/pressure/io.free'
        free.write_text('some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
                        'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')
        unbrake = (f'cp {free} {free}.tmp && mv {free}.tmp {self.tmp}/proc/pressure/io')
        return (f'echo run >> {self.counter}; case "$PWD" in {self.remotes}/*) {unbrake}; '
                f'{there};; *) {here};; esac')

    def gaps(self):
        return {g['host']: g for g in self.status()['remote_gaps']}

    def tracked_dirs(self, *names):
        """Directories of the repo that are sent to the other host (each holds a tracked
        file), committed at once."""
        for name in names:
            (self.repo / name).mkdir()
            (self.repo / name / 'keep').write_text('')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'dirs')
        return [self.repo / name for name in names]


class RunTests(RerunHereMixin, GateCase):
    def setUp(self):
        super().setUp()
        self.add_host('s3')

    def test_each_sign_runs_it_again_here_and_a_pass_here_is_the_record(self):
        dirs = self.tracked_dirs(*(f'd{n}' for n in range(len(SIGNS))))
        for n, (name, (there, code)) in enumerate(SIGNS.items()):
            with self.subTest(name):
                self.brake_here()
                cwd = dirs[n]
                before = len(self.records())
                result = self.gate('run', '--', self.where(f'{there}; exit {code}',
                                                           'echo passed-here'), cwd=cwd)
                self.assertEqual(result.returncode, 0, result.stderr)
                [record] = self.records()[before:]
                # A record of this host as any: merge evidence; the run there wrote none.
                self.assertIsNone(record['host'])
                self.assertEqual(record['exit_code'], 0)
                self.assertTrue(record['reusable'])
                self.assertIn('passed-here', result.stdout)
                self.assertIn(f'the run on s3 exited {code} with signs that host lacks '
                              'something', result.stderr)
                self.assertIn('the result here counts', result.stderr)
                note = record['replaces_remote_run']
                self.assertEqual((note['host'], note['exit_code']), ('s3', code))
                gap = self.gaps()['s3'] if n == 0 else [
                    g for g in self.status()['remote_gaps'] if g['dir'] == f'd{n}'][0]
                self.assertEqual(gap['dir'], f'd{n}')
                self.assertIn(f'the run there exited {code} with signs', gap['missing'])
                if code == 127 and name == 'exit 127':
                    self.assertTrue(gap['missing'].endswith('something: exit 127'))
                else:
                    self.assertNotIn('exit 127', gap['missing'])
                self.assertEqual(gap['output'], note['failure_output']['path'])
                self.assertEqual(self.runs(), 2 * (n + 1))
        # The same command again is a reuse of the pass here.
        there, code = SIGNS['bash']
        again = self.gate('run', '--', self.where(f'{there}; exit {code}', 'echo passed-here'),
                          cwd=dirs[2])
        self.assertIn('already passed with the same command', again.stdout)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.runs(), 2 * len(SIGNS))

    def test_a_test_failing_with_a_sign_in_its_output_fails_here_as_usual_and_is_no_gap(self):
        mixed = {
            'an assertion and a not-found line':
                "echo 'AssertionError: 1 != 2'; echo 'sh: 1: helper: not found' >&2; exit 1",
            'exit 127 after tests ran': "echo 'test_a ... ok'; echo 'test_b ... ok'; exit 127",
        }
        dirs = self.tracked_dirs('m0', 'm1')
        for n, (name, there) in enumerate(mixed.items()):
            with self.subTest(name):
                self.brake_here()
                cwd = dirs[n]
                result = self.gate('run', '--', self.where(
                    there, "echo 'AssertionError: 1 != 2'; exit 1"), cwd=cwd)
                self.assertEqual(result.returncode, 1, result.stderr)
                record = self.records()[-1]
                self.assertIsNone(record['host'])
                self.assertEqual(record['exit_code'], 1)
                self.assertFalse(record['reusable'])
                self.assertIn('it failed here too (exit 1): a test failure, not a gap of s3',
                              result.stderr)
                self.assertEqual(self.status()['remote_gaps'], [])
        self.assertEqual(len(self.records()), 2)

    def test_the_same_mixed_run_passing_here_is_a_pass_and_that_host_a_gap(self):
        self.brake_here()
        there = ("echo 'remote-only assertion: 1 != 2'; "
                 "echo 'bash: line 4: helper: command not found' >&2; exit 1")
        result = self.gate('run', '--', self.where(there, 'echo fine-here'))
        self.assertEqual(result.returncode, 0, result.stderr)
        # Shown live as it ran there.
        self.assertIn('remote-only assertion: 1 != 2', result.stdout)
        [record] = self.records()
        self.assertEqual((record['host'], record['exit_code']), (None, 0))
        self.assertNotIn('failure_output', record)
        gap = self.gaps()['s3']
        self.assertIn('bash: line 4: helper: command not found', gap['missing'])
        kept = Path(gap['output']).read_text()
        self.assertIn('remote-only assertion: 1 != 2', kept)
        self.assertIn('helper: command not found', kept)
        shown = self.gate('status').stdout
        self.assertIn(f"  s3  {self.repo}  since ", shown)
        self.assertIn(f"its output: {gap['output']}", shown)
        # The gap keeps s3 off the directory: the next run stays here.
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: (self.waiter_reasons() or [{}])[0].get('s3', '').startswith(
            'a gap since '), message='s3 kept off by the gap')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertIsNone(self.records()[-1]['host'])

    def test_exit_127_after_tests_ran_there_and_a_pass_here_is_a_pass_and_that_host_a_gap(self):
        self.brake_here()
        there = "echo 'test_a ... ok'; echo 'test_b ... ok'; exit 127"
        result = self.gate('run', '--', self.where(there, 'echo fine-here'))
        self.assertEqual(result.returncode, 0, result.stderr)
        # The pass here is the record; the run there wrote none.
        [record] = self.records()
        self.assertEqual((record['host'], record['exit_code']), (None, 0))
        self.assertTrue(record['reusable'])
        self.assertIn('fine-here', result.stdout)
        gap = self.gaps()['s3']
        self.assertTrue(gap['missing'].endswith('something: exit 127'), gap['missing'])
        # What ran there stays in the failure file the gap points to.
        kept = Path(gap['output']).read_text()
        self.assertIn('test_a ... ok', kept)
        self.assertIn('test_b ... ok', kept)
        self.assertIn(f"its output: {gap['output']}", self.gate('status').stdout)

    def test_a_sign_deep_in_a_long_output_or_a_long_line_is_found_and_kept(self):
        self.brake_here()
        # 6 MB of lines around one sign line 5000 characters long, split across chunks.
        lines = "yes 'some test output line that goes on' | head -c 3000000"
        sign = ("printf '%05000d' 0 | tr 0 x; "
                "echo ' bash: line 9: helper: command not found'")
        result = self.gate('run', '--', self.where(f'{lines}; {sign}; {lines}; exit 1',
                                                   'echo fine-here'))
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        self.assertEqual(self.records()[-1]['host'], None)
        gap = self.gaps()['s3']
        self.assertIn('bash: line 9: helper: command not found', gap['missing'])
        self.assertLess(len(gap['missing']), 600)
        # The failure file is bounded, but its first line names the sign.
        first = Path(gap['output']).read_text().splitlines()[0]
        self.assertTrue(first.startswith('[run on s3, exit 1; environment signs in its output:'),
                        first[:300])
        self.assertIn('helper: command not found', first)

    def test_a_pass_here_on_files_changed_since_the_run_there_is_no_gap(self):
        [cwd] = self.tracked_dirs('e')
        self.brake_here()
        # The test is fixed (a tracked file edited) while the run here waits.
        result = self.gate('run', '--', self.where(
            f"echo edited >> {cwd / 'keep'}; echo 'sh: 1: helper: not found' >&2; exit 1",
            'echo fine-here'), cwd=cwd)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], None)
        self.assertIn('on content other than what ran on s3', result.stderr)
        self.assertEqual(self.status()['remote_gaps'], [])

    def test_a_failure_without_a_sign_is_recorded_there_and_not_run_here(self):
        self.brake_here()
        result = self.gate('run', '--', self.where("echo 'AssertionError: 1 != 2'; exit 1",
                                                   'echo never-here'))
        self.assertEqual(result.returncode, 1, result.stderr)
        [record] = self.records()
        self.assertEqual((record['host'], record['exit_code']), ('s3', 1))
        self.assertNotIn('never-here', result.stdout)
        self.assertNotIn('replaces_remote_run', record)
        self.assertEqual(self.runs(), 1)
        self.assertEqual(self.status()['remote_gaps'], [])


class AffectedTests(RerunHereMixin, AffectedRemoteCase):
    def test_an_affected_group_sent_there_runs_again_here_and_the_summary_has_it(self):
        self.brake_here()
        self.mark(affected=dict(self.registry['affected'], commands=dict(
            self.registry['affected']['commands'],
            **{'.': self.where('echo "bash: pytest: command not found" >&2; exit 127',
                               f'echo "$PWD {{tests}}" >> {self.log}')})))
        self.touch('src/app.py')
        result = self.gate('affected', '--base', 'HEAD', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('it is not recorded as a pass or a fail and it runs here at once',
                      result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])
        [group] = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual((group['host'], group['exit_code']), (None, 0))
        [summary] = [r for r in self.records() if r.get('kind') == 'affected-summary']
        self.assertTrue(summary['passed'])
        [entry] = summary['groups']
        self.assertEqual((entry['kind'], entry['dir'], entry['exit_code'], entry['reused']),
                         ('affected', '.', 0, None))
        self.assertIn('pytest: command not found', self.gaps()['s3']['missing'])


class LightTests(RerunHereMixin, GateCase):
    def setUp(self):
        super().setUp()
        self.add_host('s3')
        (self.repo / 'tests').mkdir()
        (self.repo / 'tests/test_a.py').write_text('a = 1\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'tests')

    def test_a_light_run_runs_again_here_writes_no_record_and_says_where(self):
        self.brake_here(light_min_slots=0)
        result = self.gate('light', '--', self.where(
            'cat tests/test_a.py; echo "uv: No download found for request: cpython-3.13" >&2;'
            ' exit 2', 'echo light-here'))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('light-here', result.stdout)
        self.assertEqual(self.records(), [])
        self.assertTrue(result.stderr.rstrip().splitlines()[-1].startswith(
            'suite-gate: light run exited 0 on this host (after the run on s3 showed it '
            'lacks something) in '), result.stderr)
        self.assertIn('No download found for request', self.gaps()['s3']['missing'])
        self.assertEqual(self.runs(), 2)

    def test_a_light_run_failing_here_too_is_no_gap(self):
        self.brake_here(light_min_slots=0)
        result = self.gate('light', '--', self.where('exit 127', 'exit 3'))
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn('light run exited 3 on this host', result.stderr)
        self.assertEqual(self.status()['remote_gaps'], [])
        self.assertEqual(self.records(), [])


if __name__ == '__main__':
    unittest.main()
