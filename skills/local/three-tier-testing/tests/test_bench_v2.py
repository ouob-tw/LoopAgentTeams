"""Check the benchmark's fixture and measurement boundaries without timing budgets."""

import os
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import bench_v2


class BenchV2Test(unittest.TestCase):
    def test_state_is_forced_and_restored(self):
        with patch.dict(os.environ, {'SUITE_GATE_STATE_DIR': '/tmp/not-owned-by-benchmark',
                                     'SUITE_GATE_HCOM': '/bin/false'}):
            with bench_v2.isolated_environment() as scratch:
                state = Path(os.environ['SUITE_GATE_STATE_DIR'])
                self.assertEqual(scratch.parent, Path('/tmp').resolve())
                self.assertEqual(state.parent, scratch)
                self.assertNotIn('SUITE_GATE_HCOM', os.environ)
                state.mkdir()
            self.assertFalse(scratch.exists())
            self.assertEqual(os.environ['SUITE_GATE_STATE_DIR'], '/tmp/not-owned-by-benchmark')

    def test_explicit_live_state_is_rejected(self):
        live = Path.home() / '.local/state/suite-gate'
        with patch.dict(os.environ, {'SUITE_GATE_STATE_DIR': str(live / 'nested')}):
            with self.assertRaisesRegex(RuntimeError, 'live suite-gate state'):
                with bench_v2.isolated_environment():
                    self.fail('benchmark entered the live state')

    def test_legacy_fixture_has_exact_distribution_and_eight_current_passes(self):
        suites = [{'cwd': f'suite-{n}', 'command': f'run suite-{n}'} for n in range(16)]
        fingerprints = [f'current-{n}' for n in range(16)]
        now = datetime(2026, 12, 30, tzinfo=timezone.utc)
        records = list(bench_v2.legacy_records(suites, [{}] * 16, fingerprints, now, 'commit', 'tree'))
        self.assertEqual(Counter(r.get('kind', 'run') for r in records), bench_v2.COUNTS)
        self.assertTrue(all(now - timedelta(days=30) < datetime.fromisoformat(r['finished']) <= now
                            for r in records))
        passed = {r.get('fingerprint') for r in records if r['reusable']}
        self.assertEqual(passed.intersection(fingerprints), set(fingerprints[:8]))

    def test_failure_timer_ends_after_run_releases_resources(self):
        from gate import full_run, runner

        argv = ['/usr/bin/python3', '-c', 'raise SystemExit(1)']
        child = SimpleNamespace(args=['launcher', *argv])
        events = []
        gate = SimpleNamespace(ran=None, release=lambda: events.append('released'))

        def clock():
            if not events:
                events.append('child exit observed')
                return 1_000_000
            self.assertEqual(events, ['child exit observed', 'released', 'run returned'])
            events.append('end timestamp')
            return 4_000_000

        def run(*args):
            code = runner._drive(gate, lambda: subprocess.Popen.wait(child))
            events.append('run returned')
            return code

        with (patch.object(full_run, 'cmd_run', side_effect=run),
              patch.object(subprocess.Popen, 'wait', return_value=1),
              patch.object(bench_v2.time, 'monotonic_ns', side_effect=clock)):
            self.assertEqual(bench_v2.exit_to_run_return(argv), 3)
        self.assertEqual(events[-1], 'end timestamp')

    def test_fixed_selection_has_ten_files_and_five_hundred_distinct_rules(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as folder:
            changed, amap = bench_v2.selection_fixture(Path(folder))
            self.assertEqual(len(set(changed)), 10)
            self.assertEqual(len({tuple(rule['paths']) for rule in amap['rules']}), 500)
            self.assertTrue(all((Path(folder) / path).is_file() for path in changed))

    def test_warmup_is_validated_but_not_counted_in_median(self):
        checks = []
        ticks = iter([0, 300, 300, 400, 400, 405, 405, 475, 475, 500, 500, 540])
        results = iter(range(1, 7))
        with patch.object(bench_v2.time, 'monotonic_ns', side_effect=ticks):
            measured = bench_v2.measure(lambda: next(results), checks.append)
        self.assertEqual(checks, list(range(1, 7)))
        self.assertEqual(measured['samples_ms'], [0.0001, 0.000005, 0.00007, 0.000025, 0.00004])
        self.assertEqual(measured['median_ms'], 0.00004)


if __name__ == '__main__':
    unittest.main()
