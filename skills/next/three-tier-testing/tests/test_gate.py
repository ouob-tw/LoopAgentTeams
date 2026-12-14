"""Run the same public CLI cases against v2 in a private copy of the old fixtures."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SKILL = Path(__file__).resolve().parents[1]
OLD = SKILL.parents[1] / 'local/three-tier-testing'


class GateTests(unittest.TestCase):
    def test_selected_tests_run_directly(self):
        result = subprocess.run([sys.executable, SKILL / 'scripts/suite-gate.py', '--help'],
                                capture_output=True, text=True, check=True)
        self.assertIn('directly', result.stdout)

    def test_legacy_contract(self):
        with tempfile.TemporaryDirectory(prefix='gate-v2-') as tmp:
            root = Path(tmp).resolve()
            shutil.copytree(OLD / 'tests', root / 'tests', ignore=shutil.ignore_patterns('__pycache__'))
            shutil.copytree(SKILL / 'scripts', root / 'scripts')
            env = dict(os.environ, TMPDIR=tmp, HOME=tmp, SUITE_GATE_STATE_DIR=tmp + '/state',
                       SUITE_GATE_CONFIG=tmp + '/config.json', XDG_STATE_HOME=tmp,
                       XDG_CONFIG_HOME=tmp, PYTHONPYCACHEPREFIX=tmp + "/cache", PYTHONPATH=str(root / 'tests'))
            subprocess.run([sys.executable, Path(__file__).resolve(), tmp],
                           cwd=root, env=env, check=True, timeout=180)


if __name__ == '__main__' and len(sys.argv) == 1:
    unittest.main()

if __name__ == '__main__':
    from unittest.mock import patch
    root = Path(sys.argv[1]).resolve()
    if root != Path.cwd() or not root.name.startswith('gate-v2-') or root != Path(tempfile.gettempdir()):
        raise RuntimeError('expected isolated gate fixtures')
    import test_suite_gate as legacy

    setup = legacy.GateCase.setUp

    def isolated(case):
        setup(case)
        case.assertTrue(Path(case.env['SUITE_GATE_STATE_DIR']).resolve().is_relative_to(root))
        for name in ('ssh', 'gh'):
            case.assertEqual(shutil.which(name, path=case.env['PATH']), str(case.tmp / 'bin' / name))

    legacy.GateCase.setUp = isolated

    class SharedQueue(legacy.GateCase):
        def test_selected_build_bypasses_queue(self):
            (self.repo / '.suite-gate.json').write_text('{"heavy": ["*bun run build"]}')
            result = legacy.run_hook('bun run build', self.repo, self.env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.gate('light', '--', 'true').returncode, 2)

        def test_legacy_holder_and_pass(self):
            self.set_config(max_slots=1)
            with patch.object(legacy, 'SCRIPT', OLD / 'scripts/suite-gate.py'):
                holder, release = self.blocker('legacy')
            try:
                self.wait_until(lambda: len(self.status()['running']) == 1)
                queued = self.start('run', '--', self.suite())
                self.wait_until(lambda: len(self.status()['waiting']) == 1)
                self.assertEqual(self.runs(), 0)
            finally:
                release.touch()
            self.assertEqual(self.finish(holder)[0], 0)
            self.assertEqual(self.finish(queued)[0], 0)
            with patch.object(legacy, 'SCRIPT', OLD / 'scripts/suite-gate.py'):
                self.assertIn('already passed', self.gate('run', '--', self.suite()).stdout)
            self.assertEqual(self.runs(), 1)

    cases = [
        '__main__.SharedQueue',
        'test_suite_gate.StatusTests',
        'test_suite_gate_light.LightAdmissionRuleTests.test_a_full_suite_past_the_floor_counts_unused_light_reservations',
        'test_suite_gate.MappedHookTests.test_the_affected_reply_passes_the_hook_and_runs_the_selected_tests',
        'test_suite_gate_post_merge.PostMergeTests.test_one_failing_directory_fails_the_whole_run',
        'test_suite_gate.RunAndReuseTests.test_content_changed_during_the_run_is_recorded_but_not_reused',
        'test_suite_gate.AffectedTests.test_mapped_change_runs_selected_tests_per_directory_and_records_them',
        'test_suite_gate.HookTests.test_unwrapped_full_suites_are_blocked_with_a_ready_to_run_rewrite',
        'test_suite_gate.PrePushTests.test_main_and_tags_need_a_pass_of_every_registered_suite',
        'test_suite_gate.CleanupTests.test_more_than_30_days_triggers_on_any_run_even_a_failed_one',
        'test_suite_gate.CleanupTests.test_a_median_of_exactly_130_percent_triggers_and_just_below_does_not',
        'test_suite_gate_post_merge.NoMapTests',
        'test_suite_gate_background.BackgroundRunTests.test_push_reuses_the_background_pass_of_the_same_content',
        'test_suite_gate_remote.OffloadTests.test_a_pass_there_is_reused_here_and_status_shows_the_run_there',
        'test_suite_gate_remote_rerun_here.AffectedTests.test_an_affected_group_sent_there_runs_again_here_and_the_summary_has_it',
    ]
    unittest.main(module=None, argv=['unittest', '-v', *cases])
