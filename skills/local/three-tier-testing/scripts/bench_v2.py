#!/usr/bin/env python3
"""Reproduce the six suite-gate v2 performance checks from Spec #1138.

Run from the LoopAgentTeams checkout with:
    uv run --no-project python skills/local/three-tier-testing/scripts/bench_v2.py
Add --json for machine-readable output or --v1-reference PATH to also compare
all full fingerprints with an installed v1 script. Every run owns fresh /tmp state.
"""

import argparse
import contextlib
import json
import os
import runpy
import shlex
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from statistics import median
from unittest.mock import patch

SYSTEM_PYTHON = '/usr/bin/python3'
SCRIPTS = Path(__file__).resolve().parent
REPO = SCRIPTS.parents[3]
GATE = SCRIPTS / 'suite-gate.py'
HOOK = SCRIPTS / 'suite-gate-hook.py'
COUNTS = {'run': 7000, 'affected': 6000, 'affected-summary': 4000, 'reuse': 3000}
SAMPLES = 5
STATUS_BYTES = 100_000
REAL_CHANGES = [
    'board/package.json', 'board/src/lib/server/auth.ts', 'scripts/install-skills.py',
    'skills/local/lat/scripts/lat.py', 'skills/local/host-guard/scripts/agy-hook.py',
    'skills/local/three-tier-testing/scripts/gate/storage.py',
    'skills/local/three-tier-testing/scripts/gate/fingerprint.py',
    'skills/local/three-tier-testing/scripts/gate/affected.py',
    'skills/local/three-tier-testing/scripts/suite-gate-hook.py',
    'skills/local/three-tier-testing/SKILL.md',
]


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


@contextlib.contextmanager
def isolated_environment():
    """Replace inherited gate settings and reject a request to benchmark the live state."""
    usual = (Path.home() / '.local/state/suite-gate').resolve()
    inherited = os.environ.get('SUITE_GATE_STATE_DIR')
    if inherited and Path(inherited).resolve().is_relative_to(usual):
        raise RuntimeError('refusing to benchmark against the live suite-gate state')
    with tempfile.TemporaryDirectory(prefix='suite-gate-bench-', dir='/tmp') as folder:
        scratch = Path(folder).resolve()
        settings = {k: v for k, v in os.environ.items()
                    if not k.startswith(('SUITE_GATE_', 'GIT_', 'PYTHON'))}
        settings.update(SUITE_GATE_STATE_DIR=str(scratch / 'state'),
                        SUITE_GATE_CONFIG=str(scratch / 'missing-config.json'),
                        XDG_STATE_HOME=str(scratch / 'xdg-state'),
                        GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                        PYTHONDONTWRITEBYTECODE='1')
        with patch.dict(os.environ, settings, clear=True), patch.object(sys, 'dont_write_bytecode', True):
            yield scratch


def git(root, *args, env=None):
    return subprocess.run(['git', *args], cwd=root, env=env, capture_output=True,
                          check=True, text=True).stdout.strip()


def measure(action, check=lambda result: None):
    """Time the public operation and validate every output outside the timed interval."""
    samples = []
    for index in range(SAMPLES + 1):
        started = time.monotonic_ns()
        result = action()
        elapsed = (time.monotonic_ns() - started) / 1_000_000
        check(result)
        if index:
            samples.append(elapsed)
    return summarize(samples)


def summarize(samples):
    return {'median_ms': median(samples), 'samples_ms': samples}


def gate_process(*args, payload=None):
    return subprocess.run([SYSTEM_PYTHON, *map(str, args)], cwd=REPO, input=payload,
                          capture_output=True, check=True, timeout=90)


def legacy_records(suites, profiles, fingerprints, now, commit, tree):
    """Use the v1 wire shapes, including a missing kind for normal runs."""
    index = 0
    for kind, count in COUNTS.items():
        for entry in range(count):
            n = entry % len(suites)
            suite = suites[n]
            stamp = (now - timedelta(minutes=index)).isoformat()
            old_fp = f'{index + 1:064x}'
            record = {
                'time': stamp, 'finished': stamp, 'record_id': f'bench-{index}',
                'repo': str(REPO), 'rel_cwd': suite['cwd'],
                'cwd': str(REPO / suite['cwd']), 'command': suite['command'],
                'agent': 'benchmark', 'exit_code': 0, 'content_changed': False,
                'duration_s': 60 + n, 'reusable': True,
            }
            if kind == 'run':
                record.update(fingerprint=fingerprints[n] if entry < 8 else old_fp,
                              profile_key=profiles[n], tree=tree, mode='local',
                              purpose='release', output_tail='suite output\n' * 260)
            elif kind == 'affected':
                test = f"tests/test_{n}.py"
                record.update(kind=kind, purpose='pre-merge', base=commit, run_id=f'affected-{entry}',
                              test_fingerprints={test: old_fp}, selected_tests=[test],
                              changed_files=[f'src/module_{n}.py'], trigger_files=[])
            elif kind == 'affected-summary':
                record.update(kind=kind, tree=tree, commit=commit, base=commit,
                              run_id=f'summary-{entry}', purpose='pre-merge', passed=True,
                              rerun_only=[], groups=[{'kind': 'test', 'dir': suite['cwd'],
                                                      'command': suite['command'], 'exit_code': 0}])
            else:
                source = n if n < 8 else n + len(suites)
                record.update(kind=kind, reusable=False, purpose='release', tree=tree,
                              reused_fingerprint=fingerprints[n] if n < 8 else f'{source + 1:064x}',
                              reused_from=f'bench-{source}', reused_agent='benchmark',
                              reused_time=(now - timedelta(minutes=source)).isoformat())
            yield record
            index += 1


def migrate_fixture(suites, profiles, fingerprints, commit):
    from gate import host, storage

    state_dir = storage.state_dir()
    state_dir.mkdir()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    tree = git(REPO, 'rev-parse', f'{commit}^{{tree}}')
    with (state_dir / storage.LEDGER).open('w') as ledger:
        for record in legacy_records(suites, profiles, fingerprints, now, commit, tree):
            ledger.write(json.dumps(record) + '\n')
    (state_dir / storage.STATE_FILE).write_text(json.dumps({'seq': 2}))

    # Time the whole first status process, including its automatic migration and fsync.
    started = time.monotonic_ns()
    gate_process(GATE, 'status', '--json')
    elapsed = (time.monotonic_ns() - started) / 1_000_000
    with storage.database() as db:
        counts = {kind or 'run': count for kind, count in db.execute(
            'SELECT kind, count(*) FROM records GROUP BY kind')}
        require(counts == COUNTS, f'migration produced unexpected record counts: {counts}')
        require(db.execute("SELECT count(*) FROM records WHERE finished < ?", (
            (now - timedelta(days=30)).timestamp(),)).fetchone()[0] == 0,
            'migration fixture contains a record older than 30 days')
        require(not db.execute("SELECT 1 FROM records WHERE json_type(data, '$.evidence_missing') "
                               "IS NOT NULL LIMIT 1").fetchone(), 'record missing decision evidence')
        require(db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal', 'fixture is not WAL')
        require([storage.reusable_record(fp) is not None for fp in fingerprints]
                == [True] * 8 + [False] * 8, 'fixture must have eight hits and eight misses')
    for name in (storage.LEDGER, storage.STATE_FILE):
        require(not (state_dir / name).exists() and list(state_dir.glob(f'{name}.v1-*')),
                f'migration did not archive {name}')

    # Live PID metadata belongs to this benchmark, after migration has checked for old owners.
    holder = {'id': 'benchmark-running', 'pid': os.getpid(), 'start': host.proc_stat(os.getpid())[2],
              'since': now.timestamp(), 'agent': 'benchmark', 'cwd': str(REPO),
              'command': suites[0]['command'], 'fingerprint': fingerprints[0]}
    waiter = dict(holder, id='benchmark-waiting', command=suites[1]['command'])

    def seed_hot(state):
        state['slots'] = [holder]
        state['waiters'] = [waiter]
        state['locks'] = {fingerprints[0]: holder}

    storage.with_state(seed_hot)
    return elapsed


def benchmark_queries(suites):
    def estimate_check(result):
        output = result.stdout.decode()
        for index, suite in enumerate(suites):
            prefix = f"{suite['cwd']}: {suite['command']}: "
            outcome = 'already passed' if index < 8 else 'about '
            require(any(line.startswith(prefix + outcome) for line in output.splitlines()),
                    f'estimate did not report the expected outcome for suite {index + 1}')

    sizes = []

    def status_check(result):
        status = json.loads(result.stdout)
        require(len(status['running']) == len(status['waiting']) == 1, 'missing active status fixture')
        require(len(status['records']) == 10, 'status did not read the recent record page')
        sizes.append(len(result.stdout))

    estimate = measure(lambda: gate_process(GATE, 'estimate', '--commit', 'HEAD'), estimate_check)
    status = measure(lambda: gate_process(GATE, 'status', '--json'), status_check)
    return estimate, dict(status, max_bytes=max(sizes), bytes=sizes)


def benchmark_hook(scratch):
    payload = json.dumps({'hook_event_name': 'PreToolUse', 'tool_name': 'Bash',
                          'tool_input': {'command': 'git status'}, 'cwd': str(REPO)}).encode()

    def allowed(result):
        require(not result.stdout.strip() and not result.stderr.strip(), 'direct hook did not allow git status')

    direct = measure(lambda: gate_process(HOOK, payload=payload), allowed)
    adapter = SCRIPTS.parents[1] / 'host-guard/scripts/agy-hook.py'
    if not adapter.is_file():
        return direct, {'status': 'unavailable'}
    registration = runpy.run_path(str(adapter))
    spec = registration['wanted_hooks'](skills=SCRIPTS.parents[1], home=scratch)['suite-gate']
    handler, = registration['handlers']({'PreToolUse': spec['PreToolUse']})
    argv = shlex.split(handler['command'])
    payload = json.dumps({'hookEventName': 'PreToolUse', 'cwd': str(REPO), 'toolCall': {
        'name': 'run_command', 'args': {'CommandLine': 'git status'}}}).encode()

    def wrapped():
        return subprocess.run(argv, cwd=REPO, input=payload, capture_output=True,
                              check=True, timeout=handler['timeout'])

    def forwarded(result):
        require(not result.stderr and json.loads(result.stdout) == {},
                'AGY adapter did not return a clean allow')

    result = measure(wrapped, forwarded)
    return direct, dict(result, argv=argv, overhead_ms=result['median_ms'] - direct['median_ms'])


def object_snapshot(objects):
    """Include inode and write metadata so replacing an existing object counts as a change."""
    entries = {}
    for path in (objects, *objects.rglob('*')):
        stat = path.stat()
        entries[path.relative_to(objects)] = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    return entries


def benchmark_fingerprints(scratch, commit, registry, suites, reference):
    from gate.fingerprint import _snapshot_of, content_tree, full_suite_envversion, suite_scope
    from gate.release import suite_fingerprint

    clone = scratch / 'fingerprints'
    git(scratch, 'clone', '--shared', '--quiet', '--no-checkout', str(REPO), str(clone))
    git(clone, 'checkout', '--quiet', '--detach', commit)
    with (clone / '.suite-gate.json').open('a') as config:
        config.write('\n')
    (clone / 'bench-v2-untracked.txt').write_text('dirty work tree fixture\n')

    def batch(root, rev):
        return [suite_fingerprint(root, registry, suite, rev) for suite in suites]

    expected = batch(REPO, commit)
    require(len(set(expected)) == 16, 'expected sixteen distinct suite fingerprints')
    require(any(full_suite_envversion(REPO, registry, s['cwd'], [s['command']], commit)
                not in (None, 'invalid-environment') for s in suites), 'fixture must exercise container envversion')
    _snapshot_of.cache_clear()

    def timed_batch():
        # Reset between samples so each batch includes its own first tree and environment read.
        return batch(REPO, 'HEAD')

    def expected_batch(result):
        require(result == expected, 'HEAD fingerprints differ from pinned commit fingerprints')
        _snapshot_of.cache_clear()

    timing = measure(timed_batch, expected_batch)
    objects = clone / '.git/objects'
    before = object_snapshot(objects)
    dirty = batch(clone, None)
    dirty_tree = content_tree(clone)
    changed = object_snapshot(objects)
    writes = sum(changed.get(key) != before.get(key) for key in before.keys() | changed.keys())
    require(dirty != expected and dirty_tree != git(clone, 'rev-parse', 'HEAD^{tree}'),
            'dirty fixture did not change the fingerprints')
    # Allow the Git oracle to write objects only after observing the v2 object directory.
    index = dict(os.environ, GIT_INDEX_FILE=str(scratch / 'oracle.index'))
    git(clone, 'read-tree', 'HEAD', env=index)
    git(clone, 'add', '-A', env=index)
    require(git(clone, 'write-tree', env=index) == dirty_tree, 'dirty tree disagrees with git write-tree')
    require(content_tree(clone, commit=commit) == git(clone, 'rev-parse', 'HEAD^{tree}'),
            'committed tree disagrees with Git')
    legacy_checked = 0
    if reference:
        legacy = runpy.run_path(str(reference))
        for revision, fingerprints in ((commit, expected), (None, dirty)):
            for suite, found in zip(suites, fingerprints, strict=True):
                require(legacy['suite_fingerprint'](clone, registry, suite, revision) == found,
                        f"v1 fingerprint disagreement for {suite['cwd']} ({revision or 'dirty'})")
                argv = [suite['command']]
                scope = suite_scope(clone, registry, suite['cwd'], argv)
                require(legacy['content_tree'](clone, commit=revision, scope=scope)
                        == content_tree(clone, commit=revision, scope=scope),
                        f"v1 tree disagreement for {suite['cwd']} ({revision or 'dirty'})")
                legacy_checked += 1
    return dict(timing, dirty_object_changes=writes, legacy_comparisons=legacy_checked)


def exit_to_run_return(argv):
    from gate.full_run import cmd_run

    exited = None
    original_wait = subprocess.Popen.wait

    def observe_wait(child, *args, **kwargs):
        nonlocal exited
        code = original_wait(child, *args, **kwargs)
        if exited is None and child.args[-len(argv):] == argv:
            exited = time.monotonic_ns()
        return code

    # The local runner starts the child through a shell launcher that execs argv.
    # Start at the first completed wait for that child, and end after cmd_run's
    # release and cleanup path has returned.
    with patch.object(subprocess.Popen, 'wait', new=observe_wait):
        code = cmd_run(None, None, 'benchmark exit-1 dispatch', argv)
        returned = time.monotonic_ns()
    require(code == 1 and exited is not None, 'run did not observe the expected child exit 1')
    return (returned - exited) / 1_000_000


def benchmark_failure(scratch):
    from gate import runner

    argv = [SYSTEM_PYTHON, '-c', 'import os; os._exit(1)']
    dispatch, overhead, call_counts = [], [], []
    original = runner.reaped_records

    def timed_dispatch(code, *args, **kwargs):
        require(code == 1, f'expected exit 1, got {code}')
        started = time.monotonic_ns()
        result = original(code, *args, **kwargs)
        dispatch.append((time.monotonic_ns() - started) / 1_000_000)
        require(result == [], 'exit 1 received reaper records')
        return result

    # The query fixture has a running holder and queued waiter. Give the real
    # local run its own empty state so it can acquire and release a slot.
    signals = {sig: signal.getsignal(sig) for sig in runner.SIGNALS}
    try:
        with (patch.dict(os.environ, {'SUITE_GATE_STATE_DIR': str(scratch / 'failure-state')}),
              contextlib.chdir(REPO),
              (scratch / 'failure-stderr.log').open('w') as stderr,
              patch.object(runner.Gate, '_scope_ready', return_value=False),
              patch.object(runner, 'reaped_records', new=timed_dispatch),
              contextlib.redirect_stderr(stderr)):
            for _ in range(SAMPLES + 1):
                with patch.object(runner, 'reaped_during', return_value=[]) as poll:
                    overhead.append(exit_to_run_return(argv))
                call_counts.append(poll.call_count)
    finally:
        # The CLI entry point installs these for its short-lived process.
        for sig, handler in signals.items():
            signal.signal(sig, handler)
    require(len(dispatch) == SAMPLES + 1, 'execute did not dispatch reaping exactly once per run')

    now = datetime.now(timezone.utc)
    signal_record = {'pid': 123}
    with patch.object(runner, 'reaped_during', return_value=[signal_record]) as poll:
        require(runner.reaped_records(143, REPO, now, now) == [signal_record]
                and poll.call_count == 1, 'SIGTERM must query the reaper')
    return dict(summarize(dispatch[1:]), reaped_during_calls=call_counts,
                signal_reaped_during_calls=poll.call_count), summarize(overhead[1:])


def selection_fixture(root):
    """Ten modules, each with fifty distinct rules and a separate test for each rule."""
    changed, rules = [], []
    for module in range(10):
        folder = root / f'module-{module:02}'
        folder.mkdir()
        (folder / 'source.py').touch()
        changed.append(f'{folder.name}/source.py')
        for index in range(50):
            test = f'{folder.name}/test_{index:02}.py'
            (root / test).touch()
            pattern = f'{folder.name}/source*.py' if index == 0 else f'{folder.name}/other_{index:02}*.py'
            rules.append({'paths': [pattern], 'tests': [test]})
    return changed, {'rules': rules, 'shared': [], 'release': None}


def benchmark_selection(scratch, registry):
    from gate.affected import select_tests
    from gate.config import read_map

    root = scratch / 'selection'
    root.mkdir()
    git(root, 'init', '--quiet')
    changed, amap = selection_fixture(root)

    def fixed_check(result):
        selected, fallback = result
        require(set(selected) == {f'{Path(path).parent}/test_00.py' for path in changed} and not fallback,
                'fixed selector did not match the expected ten tests')

    fixed = measure(lambda: select_tests(root, changed, amap), fixed_check)
    real_map = read_map(registry)
    require(all((REPO / p).is_file() for p in REAL_CHANGES), 'real selection paths changed in the checkout')
    real = measure(lambda: select_tests(REPO, REAL_CHANGES, real_map))
    return fixed, dict(real, changed_files=REAL_CHANGES, rule_count=len(real_map['rules']))


def benchmark(scratch, reference):
    from gate.config import load_registry, read_full_suites
    from gate.fingerprint import suite_key
    from gate.release import suite_fingerprint

    commit = git(REPO, 'rev-parse', 'HEAD')
    registry = load_registry(REPO)
    suites = read_full_suites(registry)
    require(len(suites) == 16, f'expected 16 real LoopAgentTeams suites, got {len(suites)}')
    fingerprints = [suite_fingerprint(REPO, registry, suite, commit) for suite in suites]
    profiles = [suite_key(REPO, suite) for suite in suites]
    migration = migrate_fixture(suites, profiles, fingerprints, commit)
    estimate, status = benchmark_queries(suites)
    hook, wrapper = benchmark_hook(scratch)
    fingerprint_metric = benchmark_fingerprints(scratch, commit, registry, suites, reference)
    reap, run_return = benchmark_failure(scratch)
    fixed, real = benchmark_selection(scratch, registry)
    metrics = {
        'estimate': (estimate, 100, True),
        'status': (status, 50, status['max_bytes'] <= STATUS_BYTES),
        'hook': (hook, 35, True),
        'fingerprints': (fingerprint_metric, 80, fingerprint_metric['dirty_object_changes'] == 0),
        'exit_1_dispatch': (reap, 10, not any(reap['reaped_during_calls'])),
        'fixed_selection': (fixed, 30, True),
    }
    require(git(REPO, 'rev-parse', 'HEAD') == commit, 'HEAD changed during the benchmark')
    return {'commit': commit, 'records': COUNTS, 'suite_hits': 8, 'suite_misses': 8,
            'warmups': 1, 'measured_runs': SAMPLES,
            'metrics': {name: dict(result, limit_ms=limit,
                                   passed=result['median_ms'] <= limit and ok)
                        for name, (result, limit, ok) in metrics.items()},
            'observations': {'first_migration_status_ms': migration, 'agy_wrapper': wrapper,
                             'exit_to_run_return': run_return, 'real_selection': real}}


def print_table(result):
    print(f"Suite-gate v2 benchmark · {result['commit']}", file=sys.stderr)
    print(f"{'Metric':<20} {'Median (ms)':>12} {'Limit (ms)':>11} {'Result':>7}", file=sys.stderr)
    for name, metric in result['metrics'].items():
        verdict = 'PASS' if metric['passed'] else 'FAIL'
        print(f"{name:<20} {metric['median_ms']:>12.3f} {metric['limit_ms']:>11} {verdict:>7}",
              file=sys.stderr)
    metrics, observed = result['metrics'], result['observations']
    notes = {
        'Largest status payload (bytes)': metrics['status']['max_bytes'],
        'Dirty Git object changes': metrics['fingerprints']['dirty_object_changes'],
        'Exit-1 reaper calls': sum(metrics['exit_1_dispatch']['reaped_during_calls']),
        'First migration via status (ms)': f"{observed['first_migration_status_ms']:.3f}",
        'AGY wrapper added (ms)': f"{observed['agy_wrapper']['overhead_ms']:.3f}"
        if 'overhead_ms' in observed['agy_wrapper'] else 'unavailable',
        'Observed child exit to run return (ms)': f"{observed['exit_to_run_return']['median_ms']:.3f}",
        'Real selection (ms)': f"{observed['real_selection']['median_ms']:.3f}",
    }
    for label, value in notes.items():
        print(f'{label:<45} {value}', file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--json', action='store_true', help='omit the table on stderr')
    parser.add_argument('--v1-reference', type=Path, help='v1 suite-gate.py used for equivalent fingerprint checks')
    args = parser.parse_args(argv)
    try:
        with isolated_environment() as scratch:
            result = benchmark(scratch, args.v1_reference)
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as exc:
        print(f'bench_v2: {exc}', file=sys.stderr)
        return 2
    if not args.json:
        print_table(result)
    print(json.dumps(result, indent=2))
    return 0 if all(metric['passed'] for metric in result['metrics'].values()) else 1


if __name__ == '__main__':
    sys.exit(main())
