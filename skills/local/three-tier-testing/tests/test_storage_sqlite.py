"""The gate's SQLite storage: the switch from the old files, notices, evidence, limits, speed."""
import contextlib
import io
import json
import os
import signal
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

from test_gate import GIT_ENV, SCRIPT, GateCase, gate, git, rev

DAY = 24 * 3600
ROOT = SCRIPT.parents[4]


def ago(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat(timespec='seconds')


def run_record(fp='f' * 64, **fields):
    return {'fingerprint': fp, 'exit_code': 0, 'content_changed': False, 'reusable': True, 'duration_s': 5.0,
            'command': 'pytest', 'rel_cwd': '.', 'time': ago(120), 'finished': ago(60),
            'profile_key': {'repo': '/r/.git', 'rel_cwd': '.', 'command': 'pytest'}, **fields}


def failed_run(**fields):
    return run_record(**{'exit_code': 1, 'reusable': False, **fields})


def holder(pid=None, **fields):
    """A holder of the old state: this process when no pid is given, else one that is gone."""
    return {'id': 'h1', 'pid': pid or os.getpid(), 'start': gate.proc_stat(os.getpid())[2] if pid is None else 1,
            'sid': None, 'cgroup': None, 'agent': 'a', 'command': 'pytest', 'cwd': '/w', 'fingerprint': 'f' * 64,
            'since': time.time(), **fields}


GONE = 2 ** 22 + 1  # above the largest pid


class StoreCase(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix='suite-gate-test-')
        self.addCleanup(root.cleanup)
        self.tmp = Path(root.name).resolve()
        self.state = self.tmp / 'state'
        self.state.mkdir()
        cgroups = self.tmp / 'cgroup'
        cgroups.mkdir()
        self.env = dict(GIT_ENV, SUITE_GATE_STATE_DIR=str(self.state), SUITE_GATE_CGROUP_ROOT=str(cgroups),
                        SUITE_GATE_CONFIG=str(self.tmp / 'config.json'), HOME=str(self.tmp))
        patch = unittest.mock.patch.dict(os.environ, self.env, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.assertTrue(gate.state_dir().resolve().is_relative_to(self.tmp), 'never the state of this host')

    def write_ledger(self, *records):
        (self.state / 'ledger.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in records))

    def write_state(self, **state):
        (self.state / 'state.json').write_text(json.dumps(state))

    def archived(self, name):
        return sorted(self.state.glob(f'{name}.v1-*'))

    def python(self, code, python=sys.executable):
        head = ('import importlib.util, json, os, signal, sys\n'
                f's = importlib.util.spec_from_file_location("g", {str(SCRIPT)!r})\n'
                'g = importlib.util.module_from_spec(s); s.loader.exec_module(g)\n')
        return subprocess.Popen([python, '-c', head + code], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)


class SwitchTests(StoreCase):
    def old_files(self):
        """Old files with something in every section; returns the old state."""
        project = self.tmp / 'project'
        project.mkdir()
        (project / '.suite-gate.json').write_text(json.dumps({'full_suites': [{'command': 'pytest', 'cwd': 'web'}]}))
        unit = gate.new_unit(project, 'web', 'pytest', 12.5)
        others = [gate.new_unit(project, 'web', 'echo temporary'), gate.new_unit(self.tmp / 'gone', 'web', 'pytest')]
        state = {
            'seq': 41, 'locks': {'f': holder(GONE)}, 'slots': [holder(GONE)], 'waiters': [holder(GONE, kind='slot')],
            'light': [{'id': 'old'}], 'brake': {'on': True, 'since': 5.0}, 'host_cpu': [[1.0, 2, 3]],
            'remote': [holder(GONE, host='s3', phase='running', cache='/c')], 'remote_cleaning': [holder(GONE, host='s3')],
            'remote_hosts': {'s3': {'brake': {'on': False}}}, 'remote_gaps': {'s3\tp\t.': {'last_s': time.time()}},
            'reclaims': [{'time': ago(60), 'process_count': 0, 'processes': []}],
            'background': {'k': {'result': 'failed', 'ticket': 'u/1', 'time': ago(60)}},
            'cleanup': {gate.unit_key(u['project'], u['rel_cwd'], u['command']): u for u in (unit, *others)},
            'cleanup_issues': {'["o/r", "l"]': 7}, 'background_issues': {'["o/r", "k"]': 9},
            'environment_notices': {'sent': time.time() - 60},
            'environment_notice_pending': {'maybe': {'started': time.time() - 60, 'text': 't'}}}
        self.write_state(**state)
        self.write_ledger(run_record(), run_record('e' * 64, record_id='second'))
        self.fault = {'id': 'x', 'time': ago(60), 'project': '/p', 'host': 's3', 'envversion': '5bc8a0ab9818',
                      'stage': 'build', 'summary': 'image build failed (exit 1)'}
        (self.state / 'environment-faults.jsonl').write_text(json.dumps(self.fault) + '\n')
        return state

    def assert_taken_over(self, old):
        """Everything is there exactly once and the old files are put aside whole."""
        now = gate.read_state()
        for key in ('seq', 'brake', 'host_cpu', 'remote', 'remote_cleaning', 'remote_hosts', 'remote_gaps',
                    'reclaims', 'background', 'cleanup_issues', 'background_issues', 'environment_notices',
                    'environment_notice_pending'):
            self.assertEqual(now[key], old[key], key)
        self.assertEqual((now['locks'], now['slots'], now['waiters']), ({}, [], []))
        self.assertNotIn('light', now)
        self.assertEqual([(u['command'], u['baseline']) for u in now['cleanup'].values()], [('pytest', 12.5)])
        self.assertEqual([r['fingerprint'][0] for r in gate.read_records()], ['f', 'e'])
        self.assertEqual(gate.read_records(gate.ENVIRONMENT_FAULTS), [self.fault])
        for name in gate.LEGACY_FILES:
            self.assertFalse((self.state / name).exists(), name)
            self.assertEqual(len(self.archived(name)), 1, name)
        self.assertEqual(json.loads(self.archived('state.json')[0].read_text()), old)
        with contextlib.closing(sqlite3.connect(self.state / gate.DATABASE)) as db:
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone(), ('wal',))
            [(version, completed)] = db.execute('SELECT version, completed_at FROM migrations')
        self.assertEqual(version, 2)
        self.assertIsNotNone(gate.parse_time(completed))

    def test_everything_is_taken_over_once_and_the_old_files_are_archived(self):
        old = self.old_files()
        self.assertEqual(gate.reusable_record('f' * 64)['fingerprint'], 'f' * 64)
        self.assert_taken_over(old)

    def test_first_starts_at_the_same_time_import_once(self):
        old = self.old_files()
        go = self.tmp / 'go'
        code = (f'import time\nwhile not os.path.exists({str(go)!r}): time.sleep(0.001)\n'
                'print(len(g.read_records()))')
        starts = [self.python(code) for _ in range(6)]
        time.sleep(1)
        go.touch()
        for process in starts:
            out, err = process.communicate(timeout=60)
            self.assertEqual((process.returncode, out), (0, '2\n'), err)
        self.assert_taken_over(old)

    def killed_at(self, name):
        """Start the switch in a process that is killed when it comes to this function."""
        process = self.python(f'g.{name} = lambda *a, **k: os.kill(os.getpid(), signal.SIGKILL)\ng.read_records()')
        process.communicate(timeout=60)
        self.assertEqual(process.returncode, -signal.SIGKILL)

    def test_killed_before_the_commit_starts_over(self):
        old = self.old_files()
        self.killed_at('_insert_fault')  # the state and the ledger are written, not committed
        self.assertTrue((self.state / gate.DATABASE).exists())
        self.assertTrue(all((self.state / name).exists() for name in gate.LEGACY_FILES))
        self.assert_taken_over(old)

    def test_killed_after_the_commit_only_finishes_the_archive(self):
        old = self.old_files()
        self.killed_at('_archive_legacy')
        self.assertTrue(all((self.state / name).exists() for name in gate.LEGACY_FILES))
        self.assert_taken_over(old)

    def test_killed_between_two_renames_finishes_the_archive(self):
        old = self.old_files()
        process = self.python('rename = os.rename\ndef once(a, b):\n    rename(a, b)\n'
                              '    os.kill(os.getpid(), signal.SIGKILL)\nos.rename = once\ng.read_records()')
        process.communicate(timeout=60)
        self.assertEqual(process.returncode, -signal.SIGKILL)
        self.assertFalse((self.state / 'ledger.jsonl').exists())
        self.assert_taken_over(old)

    def test_active_local_holders_refuse_the_switch_and_change_nothing(self):
        group = self.tmp / 'cgroup/lat/one'
        group.mkdir(parents=True)
        (group / 'cgroup.procs').write_text(f'{os.getpid()}\n')
        cases = {'a group with processes, its gate gone': {'slots': [holder(GONE, cgroup='/lat/one')]},
                 'a running gate with a slot': {'slots': [holder()]},
                 'a running gate with a lock': {'locks': {'f': holder()}},
                 'a waiting gate': {'waiters': [holder(kind='slot')]},
                 'a running gate with a job on another host': {'remote': [holder(host='s3', phase='running')]}}
        self.write_ledger(run_record())
        for name, state in cases.items():
            with self.subTest(name):
                self.write_state(**state)
                with self.assertRaisesRegex(RuntimeError, 'still in use.*\n.*/w  pytest'):
                    gate.with_state(lambda state: None)
                for call in (gate.read_records, lambda: gate.append_record(run_record())):
                    self.assertRaises(gate.StateNotReady, call)
                self.assertEqual(json.loads((self.state / 'state.json').read_text()).keys(), state.keys())
                self.assertEqual(self.archived('*'), [])
                for command in ('status', 'estimate'):
                    said = subprocess.run([sys.executable, str(SCRIPT), command], cwd=ROOT, capture_output=True, text=True)
                    self.assertEqual(said.returncode, 2, said.stderr)
                    self.assertIn('still in use', said.stderr)
                    self.assertNotIn('Traceback', said.stderr)
        (group / 'cgroup.procs').write_text('')  # emptied: the switch goes through
        self.write_state(slots=[holder(GONE, cgroup='/lat/one')])
        self.assertEqual(len(gate.read_records()), 1)

    def test_an_old_gate_cannot_put_its_state_file_back_during_the_switch(self):
        self.write_state(seq=5)
        process = self.python(
            'import fcntl\ndef held(stray):\n    with open(os.path.join(os.environ["SUITE_GATE_STATE_DIR"], '
            '"state.lock"), "a") as lock:\n        try:\n            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)\n'
            '            print("free")\n        except BlockingIOError:\n            print("held")\n'
            'g._archive_legacy = held\ng.read_records()')
        self.assertEqual(process.communicate(timeout=60)[0], 'held\n')

    def test_a_remote_job_whose_gate_is_gone_stays_held_as_unconfirmed(self):
        self.write_state(remote=[holder(GONE, host='s3', phase='running', cache='/c')])
        [kept] = gate.with_state(lambda state: state['remote'])
        self.assertEqual((kept['host'], kept['cache'], kept['phase']), ('s3', '/c', 'unconfirmed'))
        self.assertEqual(gate.read_state()['remote'], [kept])

    def test_damaged_lines_are_skipped_with_one_warning(self):
        good = json.dumps(run_record())
        (self.state / 'ledger.jsonl').write_text(f'{good}\n{{"cut": \n\n[1]\nnoise\n{good}\n')
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            self.assertEqual(len(gate.read_records()), 2)
            self.assertEqual(len(gate.read_records()), 2)
        self.assertEqual(said.getvalue().count('damaged'), 1)
        self.assertIn('3 damaged line(s) skipped', said.getvalue())

    def test_a_file_an_old_gate_writes_after_the_switch_is_reported_and_kept(self):
        self.write_ledger(run_record())
        gate.read_records()
        self.write_ledger(run_record('e' * 64))
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            self.assertEqual([r['fingerprint'][0] for r in gate.read_records()], ['f'])
        self.assertIn('an old version of the gate wrote', said.getvalue())
        self.assertEqual(len(self.archived('ledger.jsonl')), 2)

    def test_reading_where_nothing_was_kept_creates_nothing(self):
        self.assertEqual((gate.read_records(), gate.read_state(), gate.records_version()), ([], {}, None))
        self.assertIsNone(gate.reusable_record('f' * 64))
        self.assertEqual(list(self.state.iterdir()), [])


class StateTests(StoreCase):
    def test_an_exception_writes_nothing_and_cold_entries_can_go(self):
        gate.with_state(lambda state: state['cleanup_issues'].update(a=1, b=2))

        def fails(state):
            state['seq'] = 9
            state['cleanup_issues'].clear()
            raise KeyError('x')
        self.assertRaises(KeyError, gate.with_state, fails)
        self.assertEqual((gate.read_state()['seq'], gate.read_state()['cleanup_issues']), (0, {'a': 1, 'b': 2}))
        gate.with_state(lambda state: state.update(seq=3) or state['cleanup_issues'].pop('a'))
        self.assertEqual((gate.read_state()['seq'], gate.read_state()['cleanup_issues']), (3, {'b': 2}))

    def test_changes_from_several_processes_all_count(self):
        code = ('for _ in range(25):\n    g.with_state(lambda s: s.update(seq=s["seq"] + 1))\n'
                '    g.append_record({"time": "2999-01-01T00:00:00+00:00"})')
        writers = [self.python(code) for _ in range(4)]
        for process in writers:
            _, err = process.communicate(timeout=60)
            self.assertEqual(process.returncode, 0, err)
        self.assertEqual((gate.read_state()['seq'], len(gate.read_records())), (100, 100))

    def test_the_hot_table_stays_small_with_long_reclaims(self):
        processes = [{'pid': n, 'command': 'x' * 5000} for n in range(500)]

        def fill(state):
            state['reclaims'] = [{'time': ago(5), 'process_count': 500, 'processes': processes}] * 10
            state['background'] = {str(n): {'result': 'passed', 'command': 'c' * 100} for n in range(16)}
        gate.with_state(fill)
        with contextlib.closing(sqlite3.connect(self.state / gate.DATABASE)) as db:
            [(size,)] = db.execute('SELECT sum(length(CAST(value AS BLOB))) FROM hot_state')
        self.assertLessEqual(size, 30 * 1024)
        self.assertEqual(gate.read_state()['reclaims'][0]['process_count'], 500)

    def test_records_older_than_90_days_go_and_the_rest_stays(self):
        self.write_state(cleanup_issues={'k': 7}, background={'b': {'result': 'passed', 'time': ago(200 * DAY)}})
        self.write_ledger(run_record('a' * 64, finished=ago(91 * DAY)), run_record('b' * 64, finished=ago(89 * DAY)))
        self.assertEqual([r['fingerprint'][0] for r in gate.read_records()], ['b'], 'not imported')
        gate.append_record(run_record('c' * 64, finished=ago(91 * DAY)))
        gate.append_record(run_record('d' * 64))
        self.assertEqual([r['fingerprint'][0] for r in gate.read_records()], ['b', 'd'])
        later = time.time() + 2 * DAY
        with unittest.mock.patch.object(gate.time, 'time', lambda: later):
            gate.append_record(run_record('e' * 64))
        self.assertEqual([r['fingerprint'][0] for r in gate.read_records()], ['d', 'e'])
        self.assertEqual((gate.read_state()['cleanup_issues'], list(gate.read_state()['background'])), ({'k': 7}, ['b']))


class EvidenceTests(StoreCase):
    FP = 'f' * 64

    def latest(self, *records):
        for record in records:
            gate.append_record(record)
        return gate.reusable_record(self.FP)

    def test_a_first_pass_without_a_kind_is_reused_also_after_the_switch(self):
        self.write_ledger(run_record(record_id='one'))
        self.assertEqual(gate.reusable_record(self.FP)['record_id'], 'one')

    def test_a_reuse_note_never_vetoes_an_older_pass_and_a_newer_failure_does(self):
        note = {'kind': 'reuse', 'reused_fingerprint': self.FP, 'fingerprint': self.FP, 'reusable': False,
                'exit_code': 0, 'time': ago(1)}
        self.assertEqual(self.latest(run_record(record_id='one'), note)['record_id'], 'one')
        changed = failed_run(content_changed=True)
        self.assertEqual(self.latest(changed)['record_id'], 'one', 'a run of changing content says nothing')
        self.assertIsNone(self.latest(failed_run()))
        self.assertEqual(self.latest(run_record(record_id='two'))['record_id'], 'two')

    def test_a_run_lacking_evidence_is_no_pass_and_hides_the_older_one(self):
        for name in ('exit_code', 'content_changed', 'reusable'):
            for value in (None, 'yes'):
                with self.subTest(name, value=value):
                    self.assertIsNotNone(self.latest(run_record()))
                    lacking = run_record(**{name: value})
                    self.assertIsNone(gate.reusable_record(self.FP, [run_record(), lacking]))
                    self.assertIsNone(self.latest(lacking))
                    self.assertIn(name, gate.read_records()[-1]['evidence_missing'])
        self.assertIsNone(gate.last_pass_time({'other': 1}))

    def affected(self, **fields):
        return {'kind': 'affected', 'exit_code': 0, 'content_changed': False, 'reusable': False, 'time': ago(60),
                **fields}

    def test_all_test_fingerprints_judge_an_affected_run_past_the_display_limits(self):
        fps = {f'tests/test_{n:04}.py': f'{n:064}' for n in range(450)}
        gate.append_record(self.affected(test_fingerprints=fps, selected_tests=list(fps),
                                         changed_files=list(fps), why={t: ['r'] for t in fps}))
        [record] = gate.read_records()
        self.assertEqual((len(record['selected_tests']), record['selected_tests_total']), (200, 450))
        self.assertEqual(record['test_fingerprints'], fps)
        self.assertEqual(gate.earlier_test_passes(fps)[1], [])
        last = list(fps)[-1]
        self.assertIn(last, gate.earlier_test_passes(dict(fps, **{last: 'changed'}))[1])

    def test_affected_runs_lacking_evidence_are_not_reused(self):
        fps = {'tests/test_a.py': 'a' * 64}
        for lacking in ({}, {'test_fingerprints': {}}, {'test_fingerprints': dict(fps, other=None)},
                        {'test_fingerprints': fps, 'content_changed': None},
                        {'test_fingerprints': fps, 'reusable': None}, {'test_fingerprints': fps, 'exit_code': None}):
            with self.subTest(lacking):
                gate.append_record(self.affected(**lacking))
                self.assertEqual(gate.earlier_test_passes(fps)[1], ['tests/test_a.py'])
        for lacking in ({'check_fingerprint': None}, {'check_fingerprint': 'c', 'content_changed': None}):
            gate.append_record(self.affected(**lacking))
            self.assertIsNone(gate.earlier_check_pass(lacking['check_fingerprint']))
        gate.append_record(self.affected(check_fingerprint='c'))
        self.assertIsNotNone(gate.earlier_check_pass('c'))
        gate.append_record(self.affected(test_fingerprints=fps))
        self.assertEqual(gate.earlier_test_passes(fps)[1], [])

    def test_hashes_for_only_some_of_the_selected_tests_prove_nothing(self):
        tests = [f'test_{n}.py' for n in range(250)]
        fps = {test: 'a' * 64 for test in tests}
        some = dict(list(fps.items())[:-1])
        partial = [self.affected(selected_tests=tests, test_fingerprints=some),
                   self.affected(selected_tests=tests[:-1] + ['other.py'], test_fingerprints=fps),
                   self.affected(selected_tests=['test_0.py', 'test_1.py'], test_fingerprints={'test_0.py': 'a' * 64}),
                   self.affected(selected_tests=[], test_fingerprints=fps),
                   self.affected(selected_tests='test_0.py', test_fingerprints=fps),
                   self.affected(selected_tests=tests[:200], selected_tests_total=251, test_fingerprints=fps)]
        self.write_ledger(*partial)
        self.assertEqual(gate.earlier_test_passes(fps)[0], [])
        self.assertEqual([r['evidence_missing'] for r in gate.read_records()], [['test_fingerprints']] * len(partial))
        gate.append_record(self.affected(selected_tests=tests, test_fingerprints=fps))
        whole = gate.read_records()[-1]
        self.assertEqual(gate.earlier_test_passes(fps)[1], [])
        gate.append_record(whole)  # as stored, with the list already cut
        self.assertNotIn('evidence_missing', gate.read_records()[-1])

    def test_an_empty_kind_is_a_run_and_malformed_rows_do_not_stop_the_switch(self):
        lacking = run_record(kind='')
        del lacking['exit_code']
        odd = [run_record('b' * 64, exit_code=10 ** 30, duration_s=10 ** 400), run_record('c' * 64, command='\ud800'),
               run_record('d' * 64, kind=['x']), run_record('d' * 64, kind=5), run_record(['e']),
               run_record('9' * 64, file_seconds={str(n): 'x' for n in range(60)}, profile_key={'a': [1]})]
        self.write_ledger(run_record('c' * 64), run_record(), lacking, *odd, run_record('a' * 64, kind=''))
        self.assertEqual(len(gate.read_records()), 10)
        self.assertIsNone(gate.reusable_record(self.FP))
        self.assertIsNone(gate.reusable_record('c' * 64), 'what is left of a row still hides the older pass')
        self.assertIsNone(gate.reusable_record('d' * 64))
        self.assertIsNotNone(gate.reusable_record('a' * 64))
        gate.append_record(lacking)

    def test_folder_trees_and_reaped_survive_the_append_and_the_switch(self):
        trees = {f'skills/local/skill-{n}': f'{n:040}' for n in range(300)}
        reaped = [{'pid': n, 'command': 'x' * 300, 'why': 'owner agent ended'} for n in range(250)]
        run = failed_run(folder_trees=trees, reaped=reaped, scope=None)
        summary = self.summary(groups=[{'dir': '.', 'interrupted': True, 'reaped': reaped}])
        self.write_ledger(run, summary)
        gate.append_record(run)
        gate.append_record(summary)
        records = gate.read_records()
        for kept in (records[0], records[2]):
            self.assertEqual((kept['folder_trees'], kept['reaped']), (trees, reaped))
        for kept in (records[1], records[3]):
            self.assertEqual(kept['groups'][0]['reaped'], reaped)

    def summary(self, **fields):
        return {'kind': 'affected-summary', 'purpose': 'pre-merge', 'tree': 't', 'base': 'b', 'run_id': 'r',
                'passed': True, 'content_changed': False, 'rerun_only': [], 'time': ago(60), **fields}

    def test_a_summary_keeps_every_rerun_and_does_not_pass_without_its_evidence(self):
        reruns = [{'kind': 'affected', 'dir': str(n), 'fingerprint': f'{n:064}', 'failed_first': ['a']}
                  for n in range(300)]
        gate.append_record(self.summary(rerun_only=reruns, groups=[{'dir': str(n)} for n in range(300)]))
        gate.append_record(self.summary(purpose='post-merge'))
        [kept] = gate.affected_summaries('pre-merge', 't')
        self.assertEqual((kept['passed'], kept['rerun_only']), (True, reruns))
        self.assertEqual((len(kept['groups']), kept['groups_total']), (200, 300))
        for lacking in (*({name: None} for name in ('tree', 'base', 'run_id', 'passed', 'content_changed',
                                                    'rerun_only')),
                        {'rerun_only': {}}, {'rerun_only': [{'dir': '.'}]}, {'rerun_only': [3]},
                        *({'rerun_only': [dict(reruns[0], **wrong)]} for wrong in (
                            {'failed_first': 123}, {'failed_first': 'a'}, {'failed_first': [1]}, {'failed_first': None},
                            {'fingerprint': 5}, {'dir': None}, {'kind': 1}))):
            with self.subTest(lacking):
                gate.append_record(self.summary(**lacking))
                self.assertIs(gate.read_records()[-1]['passed'], False)

    def test_display_fields_are_cut_by_bytes_with_a_mark(self):
        seconds = {f'test_{n}.py': float(n) for n in range(80)}
        record = failed_run(output_tail='測' * 3000 + 'the end', why='因' * 2000, file_seconds=seconds,
                            trigger_files=['t'] * 201)
        gate.append_record(record)
        [kept] = gate.read_records()
        self.assertLessEqual(len(kept['output_tail'].encode()), 4096)
        self.assertTrue(kept['output_tail'].startswith('[earlier output cut]\n測'))
        self.assertTrue(kept['output_tail'].endswith('the end'))
        self.assertLessEqual(len(kept['why'].encode()), 2048)
        self.assertTrue(kept['why'].endswith('因 [cut]'))
        self.assertEqual(sorted(kept['file_seconds'].values()), [float(n) for n in range(30, 80)])
        self.assertEqual((kept['file_seconds_total'], kept['trigger_files_total']), (80, 201))
        self.assertEqual(len(record['trigger_files']), 201, 'the record of the caller is not changed')
        gate.append_record(self.affected(test_fingerprints={'a': 'b'}, why={f'test_{n}': ['理由'] for n in range(500)}))
        cut = gate.read_records()[-1]
        self.assertLessEqual(len(json.dumps(cut['why'], ensure_ascii=False, separators=(',', ':')).encode()), 2048)
        self.assertEqual((cut['why_total'], cut['why_truncated']), (500, True))


class QueryTests(StoreCase):
    def test_estimate_status_and_background_never_read_the_whole_history(self):
        repo = self.tmp / 'repo'
        repo.mkdir()
        suites = [{'command': f'echo {n}'} for n in range(3)]
        (repo / '.suite-gate.json').write_text(json.dumps({'full_suites': suites}))
        for args in (('init', '-q'), ('add', '-A'), ('commit', '-qm', 'init')):
            git(repo, *args)
        registry, head = gate.load_registry(repo), rev(repo, 'HEAD')
        first, second, _ = gate.read_full_suites(registry)
        gate.append_record(run_record(gate.suite_fingerprint(repo, registry, first, head)))
        gate.append_record(run_record(profile_key=gate.suite_key(repo, second), duration_s=90, finished=ago(3 * DAY)))
        key = json.dumps(gate.suite_key(repo, second), sort_keys=True)
        failed = {'result': 'failed', 'ticket': None, 'commit': head, 'fingerprint': 'f' * 64, 'exit_code': 1,
                  'project': str(repo), 'rel_cwd': '.', 'command': 'echo 1'}
        gate.with_state(lambda state: state.update(background={key: dict(failed, time=ago(DAY))}))
        shown = io.StringIO()
        with unittest.mock.patch.object(gate, 'read_records', side_effect=AssertionError('read everything')), \
                contextlib.chdir(repo), contextlib.redirect_stdout(shown):
            for _ in range(2):  # worked out, then remembered
                self.assertEqual(gate.cmd_estimate('HEAD'), 0)
            plan = gate.background_plan(repo, registry, head)
            self.assertEqual(gate.cmd_status(True, None, 10), 0)
        *estimates, status = shown.getvalue().splitlines()
        self.assertEqual([line for line in estimates if line.startswith('.: ')], 2 * [
            '.: echo 0: already passed', '.: echo 1: about 1m30s', '.: echo 2: no passing record, time unknown'])
        self.assertEqual([why for _, _, why in plan], ['this content already passed', None, None])
        self.assertEqual(len(json.loads(status)['background_failures']), 1, 'failed after its last pass')

    def damage_the_rest(self):
        """Make every record so far unreadable: a query that decodes one it does not need fails."""
        with contextlib.closing(sqlite3.connect(self.state / gate.DATABASE)) as db, db:
            db.execute("UPDATE records SET data = 'not JSON'")
        self.assertRaises(ValueError, gate.read_records)

    def test_admission_reuse_and_evidence_queries_read_only_what_they_ask_for(self):
        profile = {'cpu_peak_cores': 2.0, 'mem_peak_bytes': 10}
        other = {'repo': '/other/.git', 'rel_cwd': '.', 'command': 'other'}
        for n in range(20):
            gate.append_record(run_record(f'{n:064}', profile_key=other, profile=profile, command='other'))
            gate.append_record({'kind': 'affected', 'exit_code': 0, 'content_changed': False, 'reusable': False,
                                'time': ago(60), 'test_fingerprints': {'other.py': str(n), 'more.py': 'x'}})
            gate.append_record({'kind': 'affected-summary', 'purpose': 'pre-merge', 'tree': f'other{n}'})
        self.damage_the_rest()
        key = run_record()['profile_key']
        for cores in (1.0, 3.0, 2.0):
            gate.append_record(run_record(profile=dict(profile, cpu_peak_cores=cores), duration_s=cores))
        gate.append_record(run_record(profile=dict(profile, cpu_peak_cores=9.0, fallback=True), duration_s=None))
        passed = {'kind': 'affected', 'exit_code': 0, 'content_changed': False, 'reusable': False, 'time': ago(60)}
        gate.append_record(dict(passed, test_fingerprints={'a.py': '1', 'b.py': '2'}, record_id='tests'))
        gate.append_record(dict(passed, check_fingerprint='c', record_id='check'))
        gate.append_record(dict(passed, check_fingerprint='c', exit_code=1))
        gate.append_record({'kind': 'affected-summary', 'purpose': 'pre-merge', 'tree': 't', 'run_id': 'mine'})

        self.assertEqual(gate.measured_reservation(key, 2), {'cpu_cores': 3.0, 'mem_bytes': 10})
        self.assertEqual(gate.measured_reservation(key, 1), {'cpu_cores': 2.0, 'mem_bytes': 10})
        self.assertIsNone(gate.measured_reservation({'none': 1}, 2))
        self.assertEqual(gate.last_pass_duration(key=key), 2.0)
        self.assertEqual(gate.earlier_check_pass('c')['record_id'], 'check')
        found, left = gate.earlier_test_passes({'a.py': '1', 'b.py': '2', 'new.py': '3'})
        self.assertEqual(([(r['record_id'], same) for r, same in found], left),
                         ([('tests', {'a.py': '1', 'b.py': '2'})], ['new.py']))
        self.assertEqual([s['run_id'] for s in gate.affected_summaries('pre-merge', 't')], ['mine'])
        self.assertEqual(len(gate.suite_runs('.', 'pytest')), 4)
        self.assertEqual([e['passed'] for e in gate.fingerprint_evidence('f' * 12)], [True])

        class Claims:  # what start_claim needs of a gate
            claims, claim, extra, cwd, remote, me = 0, None, {}, self.tmp, None, {'id': 'i', 'agent': 'a'}
            end_claim = staticmethod(lambda: None)
        with unittest.mock.patch.object(gate, 'hcom_command', lambda: ['hcom']), \
                unittest.mock.patch.object(gate, 'SuiteClaim') as claim:
            gate.Gate.start_claim(Claims(), {'profile_key': key})
        self.assertAlmostEqual(claim.call_args.args[3] - time.time(), 2.0, delta=1)

    def test_the_install_check_reads_only_the_runs_of_its_suite(self):
        repo = self.tmp / 'repo'
        (repo / 'skills/one').mkdir(parents=True)
        (repo / 'skills/one/SKILL.md').write_text('x')
        registry = {'full_suites': [{'command': 'echo one', 'cwd': 'skills/one'}]}
        (repo / '.suite-gate.json').write_text(json.dumps(registry))
        for args in (('init', '-q'), ('add', '-A'), ('commit', '-qm', 'init')):
            git(repo, *args)
        gate.append_record(run_record())
        self.damage_the_rest()
        self.assertEqual([why for *_, why in gate.lacking_folder_suites(repo, registry, ['skills/one'])[1]], ['missing'])
        info = gate.fingerprint(repo / 'skills/one', ['echo one'])
        gate.append_record(run_record(**{k: info[k] for k in ('fingerprint', 'tree', 'scope', 'folder_trees')
                                         if k != 'fingerprint'}, fp=info['fingerprint'], rel_cwd='skills/one',
                                      command='echo one'))
        self.assertEqual(gate.lacking_folder_suites(repo, registry, ['skills/one'])[1], [])

    def test_a_named_fingerprint_is_judged_by_its_newest_result_past_any_reuse_notes(self):
        gate.append_record(run_record(record_id='pass'))
        for _ in range(12):
            gate.append_record({'kind': 'reuse', 'reused_fingerprint': 'f' * 64, 'exit_code': 0, 'time': ago(1)})
        with contextlib.redirect_stdout(io.StringIO()) as shown:
            gate.cmd_status(True, 'f' * 12, 10)
        [found] = json.loads(shown.getvalue())['evidence']
        self.assertEqual((found['fingerprint'], found['record_id'], found['passed']), ('f' * 64, 'pass', True))
        for record in (failed_run(), run_record(reusable=None), run_record(content_changed=True)):
            gate.append_record(record)
            self.assertIs(gate.fingerprint_evidence('f' * 12)[0]['passed'], False)
        gate.append_record(run_record('f' * 63 + 'e'))
        self.assertEqual(len(gate.fingerprint_evidence('f' * 12)), 2)

    def test_passes_are_found_by_any_python_version(self):
        fps = {'tests/test_測試.py': 'a' * 64}
        record = {'kind': 'affected', 'exit_code': 0, 'content_changed': False, 'reusable': False,
                  'time': ago(60), 'test_fingerprints': fps}
        self.write_ledger(record)  # one through the switch, one appended
        gate.append_record(record)
        with contextlib.closing(sqlite3.connect(self.state / gate.DATABASE)) as db:
            stored = db.execute('SELECT test FROM passed_tests ORDER BY record').fetchall()
        # From coreutils: the test, a zero byte and the hash through `b2sum -l 64`.
        self.assertEqual(stored, [(int.from_bytes(bytes.fromhex('ce94641e6d6165eb'), 'big', signed=True),)] * 2)
        code = f'import json\nprint(json.dumps(g.earlier_test_passes({fps!r})[1]))'
        pythons = {sys.executable, *filter(os.path.exists, ['/usr/bin/python3'])}
        for python in pythons:
            with self.subTest(python):
                out, err = self.python(code, python).communicate(timeout=60)
                self.assertEqual(out, '[]\n', err)

    def test_expired_affected_passes_are_no_longer_found(self):
        fps = {'a.py': '1'}
        gate.append_record({'kind': 'affected', 'exit_code': 0, 'content_changed': False, 'reusable': False,
                            'finished': ago(89 * DAY), 'test_fingerprints': fps})
        self.assertEqual(gate.earlier_test_passes(fps)[1], [])
        later = time.time() + 2 * DAY
        with unittest.mock.patch.object(gate.time, 'time', lambda: later):
            gate.append_record(run_record())
        self.assertEqual(gate.earlier_test_passes(fps), ([], ['a.py']))
        with contextlib.closing(sqlite3.connect(self.state / gate.DATABASE)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM passed_tests').fetchone(), (0,))


class NoticeTests(GateCase):
    """An attempt taken over from the old state is checked against the HCOM receipts."""
    EVENT = {'id': 'e2', 'project': '/p', 'worktree': '/w', 'envversion': 'v1'}
    KEY = json.dumps(['/p', 'v1'])

    def setUp(self):
        super().setUp()
        self.state.mkdir()
        self.attempt = {'started': time.time() - 3 * DAY, 'sender': 'tester', 'to': 'controller', 'text': 'earlier'}
        (self.state / 'state.json').write_text(json.dumps({'environment_notice_pending': {self.KEY: self.attempt}}))

    def meet_the_fault(self):
        with unittest.mock.patch.dict(os.environ, self.env, clear=True), \
                unittest.mock.patch.object(gate, 'environment_controller', lambda *a: 'controller'), \
                contextlib.redirect_stderr(io.StringIO()):
            gate.notify_environment_fault(self.EVENT, 'build failed')
            state = gate.read_state()
        return state['environment_notices'], state['environment_notice_pending']

    def sent(self):
        return [json.loads(line)['message'] for line in self.notices.read_text().splitlines()] \
            if self.notices.exists() else []

    def test_confirmed_delivery_starts_24_quiet_hours_now(self):
        self.notices.write_text(json.dumps({'to': 'controller', 'message': 'earlier', 'ts': ago(3 * DAY)}) + '\n')
        started = time.time()
        quiet, pending = self.meet_the_fault()
        self.assertEqual((list(quiet), pending, self.sent()), ([self.KEY], {}, ['earlier']))
        self.assertGreaterEqual(quiet[self.KEY], started)
        self.meet_the_fault()
        self.assertEqual(self.sent(), ['earlier'])

    def test_confirmed_non_delivery_clears_the_attempt_and_sends_again(self):
        quiet, pending = self.meet_the_fault()
        self.assertEqual((list(quiet), pending), ([self.KEY], {}))
        self.assertEqual(self.sent(), ['build failed\nEvent e2'])

    def test_an_attempt_that_cannot_be_checked_stays_pending(self):
        hcom = self.tmp / 'bin/hcom'
        working = hcom.read_text()
        hcom.write_text('#!/bin/sh\nexit 1\n')
        for _ in range(2):
            self.assertEqual(self.meet_the_fault(), ({}, {self.KEY: self.attempt}))
        self.assertEqual(self.sent(), [])
        hcom.write_text(working)  # it can be checked again
        self.assertEqual(self.meet_the_fault()[1], {})
        self.assertEqual(len(self.sent()), 1)


class CleanupScopeTests(GateCase):
    def test_only_registered_suites_get_a_cleanup_window(self):
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [{'command': 'echo full'}]}))
        for command in ('echo full', 'echo temporary'):
            self.assertEqual(self.gate('run', '--', command).returncode, 0)
        self.assertEqual([u['command'] for u in self.status()['cleanup']], ['echo full'])
        refused = self.gate('cleanup-done', '--command', 'echo temporary')
        self.assertEqual(refused.returncode, 2)
        self.assertIn('not a registered full suite', refused.stderr)


class EstimatePlanTests(StoreCase):
    """What `estimate` remembers of a commit is never wrong: it equals the answer worked out anew."""

    def setUp(self):
        super().setUp()
        self.repo = self.tmp / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-q')
        (self.repo / 'web').mkdir()
        (self.repo / 'web/app.txt').write_text('one')
        self.register({'command': 'echo web', 'cwd': 'web'})
        self.commit()

    def register(self, *suites, **more):
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': suites, **more}))

    def commit(self):
        git(self.repo, 'add', '-A')
        git(self.repo, 'commit', '-qm', 'change')

    def plan(self, revision='HEAD'):
        """The plan, checked against the fingerprints a pre-push check works out."""
        with contextlib.chdir(self.repo):
            root, common, commit = gate.locate(revision)
            plan = gate.suites_of_commit(root, common, commit)
        registry = gate.release_registry(self.repo, commit)
        suites = gate.read_full_suites(registry)
        self.assertEqual([(p['cwd'], p['command'], p['fingerprint'], p['profile_key']) for p in plan],
                         [(s['cwd'], s['command'], gate.suite_fingerprint(self.repo, registry, s, commit),
                           gate.suite_key(self.repo, s)) for s in suites])
        return plan

    def worked_out(self):
        """How many suites one plan() has to fingerprint beyond those of its own check."""
        wrapped = unittest.mock.Mock(wraps=gate.suite_fingerprint)
        with unittest.mock.patch.object(gate, 'suite_fingerprint', wrapped):
            suites = len(self.plan())
        return wrapped.call_count - suites

    def test_a_commit_is_worked_out_once(self):
        self.assertEqual([self.worked_out() for _ in range(3)], [1, 0, 0])

    def test_uncommitted_changes_do_not_count_and_a_new_commit_does(self):
        first = self.plan()
        (self.repo / 'web/app.txt').write_text('two')
        self.register({'command': 'echo other'}, {'command': 'echo web', 'cwd': 'web'})
        self.assertEqual(self.plan(), first, 'the commit is what is pushed')
        self.commit()
        second = self.plan()
        self.assertEqual([p['command'] for p in second], ['echo other', 'echo web'])
        self.assertEqual(self.plan('HEAD^'), first)

    def test_a_registry_that_adds_work_tree_files_is_never_remembered(self):
        self.register({'command': 'echo web', 'cwd': 'web'}, fingerprint_include=['.env.test'])
        (self.repo / '.gitignore').write_text('.env.test\n')
        (self.repo / '.env.test').write_text('A=1')
        self.commit()
        first = self.plan()
        (self.repo / '.env.test').write_text('A=2')
        self.assertNotEqual(self.plan(), first)

    def test_a_commit_without_a_registry_follows_the_work_tree(self):
        (self.repo / '.suite-gate.json').unlink()
        self.commit()
        for command in ('echo a', 'echo b'):
            self.register({'command': command})
            self.assertEqual([p['command'] for p in self.plan()], [command])

    def test_a_linked_suite_directory_other_code_and_another_repository_are_worked_out_again(self):
        self.plan()
        (self.repo / 'web').rename(self.repo / 'real')
        (self.repo / 'web').symlink_to('real')
        self.plan()
        (self.repo / 'web').unlink()
        (self.repo / 'real').rename(self.repo / 'web')
        self.assertEqual(self.worked_out(), 0)
        with unittest.mock.patch.object(gate, 'gate_code', lambda: 'another version'):
            self.assertEqual(self.worked_out(), 1)
        git(self.tmp, 'clone', '-q', str(self.repo), str(self.tmp / 'clone'))
        git(self.tmp / 'clone', 'worktree', 'add', '-q', '--detach', str(self.tmp / 'tree'))
        (self.repo).rename(self.tmp / 'moved')
        (self.tmp / 'tree').rename(self.repo)
        git(self.tmp / 'clone', 'worktree', 'repair', str(self.repo))
        self.assertEqual(self.worked_out(), 1, 'the same path and commit in another repository')

    def test_an_unknown_revision_is_refused(self):
        with contextlib.chdir(self.repo):
            for revision in ('nope', '--all', '-x'):
                with self.subTest(revision), contextlib.redirect_stderr(io.StringIO()) as said:
                    self.assertEqual(gate.cmd_estimate(revision), 2)
                    self.assertIn('unknown commit', said.getvalue())
        with contextlib.chdir(self.tmp), contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(gate.cmd_estimate(None), 2)
            self.assertIn('no .suite-gate.json', said.getvalue())


@unittest.skipUnless(os.environ.get('SUITE_GATE_RUN_BENCHMARK') == '1',
                     'set SUITE_GATE_RUN_BENCHMARK=1 for the dedicated timing run')
class BenchmarkTests(StoreCase):
    """The limits of ouob-tw/LoopAgentTeams-work#1143, on this project's registry and history.
    Whole processes, one warm-up and then the median of five; run it on a host with little load."""
    RECORDS = {'run': 7000, 'affected': 6000, 'affected-summary': 4000, 'reuse': 3000}

    def fill(self, repo):
        """20,000 records of the last 30 days: 8 of the 16 suites passed on this content."""
        registry = json.loads((repo / '.suite-gate.json').read_text())
        suites = gate.read_full_suites(registry)
        self.assertEqual(len(suites), 16)
        plan = [(s, gate.suite_fingerprint(repo, registry, s, rev(repo, 'HEAD')), gate.suite_key(repo, s))
                for s in suites]
        files = [f'board/tests/server/some-feature-{n:03}.test.ts' for n in range(240)]
        kinds = [kind for kind, count in self.RECORDS.items() for _ in range(count)]
        kinds = [kinds[n * 7919 % len(kinds)] for n in range(len(kinds))]  # mixed, the same every time
        first = time.time() - 29 * DAY
        with (self.state / 'ledger.jsonl').open('w') as ledger:
            for n, kind in enumerate(kinds):
                suite, fp, key = plan[n % 16]
                at = datetime.fromtimestamp(first + n * 29 * DAY / len(kinds), timezone.utc).isoformat()
                some = files[n % 200:n % 200 + 5 + n % 35]
                record = {'record_id': f'{n:032}', 'agent': 'lead-r1-3-some', 'time': at, 'finished': at,
                          'repo': str(repo), 'tree': f'{n:040}', 'command': suite['command'], 'cwd': str(repo),
                          'rel_cwd': suite['cwd'], 'exit_code': 0, 'content_changed': False, 'reusable': False,
                          'purpose': 'post-merge', 'run_id': f'{n:032}'}
                if kind == 'run':
                    newest = n >= len(kinds) - 200 and n % 16 < 8
                    record.update(fingerprint=fp if newest else f'{n:064}', reusable=True, duration_s=61.5,
                                  profile_key=key, output_tail='line of output\n' * 80,
                                  file_seconds={f: 1.5 for f in some})
                    if n % 10 == 9 and not newest:
                        record.update(reusable=False, exit_code=1, failure_output={
                            'path': f'/state/failures/{n}.log', 'sha256': f'{n:064}', 'bytes': 9000})
                elif kind == 'affected':
                    record.update(kind=kind, fingerprint=f'{n:064}', selected_tests=some, changed_files=some,
                                  test_fingerprints={f: f'{n:064}' for f in some}, why={f: ['a rule'] for f in some},
                                  output_tail='line of output\n' * 80, base='b' * 40)
                elif kind == 'reuse':
                    record.update(kind=kind, reused_fingerprint=fp, reused_time=at)
                else:
                    record.update(kind=kind, base='b' * 40, commit='c' * 40, passed=True, rerun_only=[],
                                  changed_files=some, groups=[{'kind': 'affected', 'dir': 'board', 'tests': some}])
                ledger.write(json.dumps(record) + '\n')
        units = {}
        for suite, _, key in plan:
            unit = gate.new_unit(repo, suite['cwd'], suite['command'], 60.0)
            unit.update(samples=[61.0] * 5, sample_count=9,
                        slowest={'time': ago(60), 'files': [[f, 1.5] for f in files[:10]]})
            units[json.dumps(key)] = unit
        self.write_state(cleanup=units, remote=[holder(GONE, host='s3', phase='running', cache='/c')], background={
            json.dumps(key, sort_keys=True): {'result': 'failed', 'ticket': None, 'time': ago(20 * DAY),
                                              'project': str(repo), 'rel_cwd': s['cwd'], 'command': s['command'],
                                              'commit': 'c' * 40, 'exit_code': 1, 'fingerprint': fp}
            for s, fp, key in plan})
        started = time.perf_counter()
        self.assertEqual(len(gate.read_records()), 20000)
        return time.perf_counter() - started

    def median_ms(self, repo, *args):
        """(median of five runs after a warm-up, the last output)."""
        bare, command = ['/usr/bin/python3', '-c', 'pass'], ['/usr/bin/python3', str(SCRIPT), *args]
        self.timed(command, repo)
        runs = [self.timed(command, repo) for _ in range(5)]
        starts = [self.timed(bare, repo)[0] for _ in range(5)]
        median = statistics.median(ms for ms, _ in runs)
        print(f'\n{args[0]}: median {median:.1f} ms of {", ".join(f"{ms:.1f}" for ms, _ in runs)}; bare Python start '
              f'{statistics.median(starts):.1f} ms; load {os.getloadavg()[0]:.1f}', file=sys.stderr)
        return median, runs[-1][1]

    def timed(self, command, repo):
        started = time.perf_counter()
        done = subprocess.run(command, cwd=repo, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return (time.perf_counter() - started) * 1000, done.stdout

    def test_estimate_and_status_are_quick_with_20000_records(self):
        repo = self.tmp / 'repo'
        git(self.tmp, 'clone', '-q', '--shared', str(ROOT), str(repo))
        switch = self.fill(repo)

        def hold(state):  # this test process stands for running and waiting gates
            state['slots'] += [holder(id=str(n), command='pytest', reservation=None) for n in range(4)]
            state['locks'] = {str(n): holder(id=str(n)) for n in range(4)}
            state['waiters'] += [holder(id=str(n), kind='slot', seq=n) for n in range(4, 7)]
        gate.with_state(hold)
        estimate, text = self.median_ms(repo, 'estimate', '--commit', 'HEAD')
        status, shown = self.median_ms(repo, 'status', '--json')
        print(f'status prints {len(shown.encode()) / 1024:.1f} KB; the switch of 20000 records took {switch:.1f} s',
              file=sys.stderr)
        self.assertEqual((text.count(': already passed'), text.count(': about ')), (8, 8), text)
        self.assertEqual((len(json.loads(shown)['running']), len(json.loads(shown)['records'])), (4, 10))
        self.assertLessEqual(len(shown.encode()), 100 * 1024)
        self.assertLessEqual(estimate, 100)
        self.assertLessEqual(status, 50)


if __name__ == '__main__':
    unittest.main()
