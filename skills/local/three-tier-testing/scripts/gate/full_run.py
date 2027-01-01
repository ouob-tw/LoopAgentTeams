"""`run`: one full suite, or every registered one in a clean checkout."""

import contextlib
import functools
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

from .affected import change_base, changed_files, select_tests, unselected_new_tests, warn_unselected
from .common import (
    Interrupted, SCRIPT, SIGNALS, affected_command, dir_key, gate_command, git_paths, head_commit,
    ignored_files, post_merge_command, rel_cwd, repo_root, warn)
from .config import (
    include_patterns, is_mapped, load_config, load_registry, read_full_suites, read_map, suite_cwd)
from .fingerprint import fingerprint
from .host import _child_setup, _end_with_parent
from .output import relay_lines
from .release import rerun_refused
from .runner import (
    Gate, _drive, _guarded, copy_checkout_inputs, head_checkout, missing_here, prepare_dependencies,
    prepare_failed)
from .shell import normalize_command
from .storage import reusable_record, state_dir

PURPOSE_CHOICES = ('--purpose release (before a release), --purpose post-merge (after a batch '
                   'is merged, only in a project without an affected-test map), or --reason '
                   '"<why the full suite is needed>"')


def post_merge_refused(purpose):
    if purpose != 'post-merge' or not is_mapped(load_registry(Path.cwd()) or {}):
        return None
    warn('this project has an affected-test map, so after a batch is merged the gate runs the '
         'tests the batch affects instead of the full suite:\n'
         f'  {post_merge_command()}\n'
         'It writes one summary record of the whole run. When a full suite is really needed, '
         'run it with --reason "<why the full suite is needed>" instead of --purpose post-merge.')
    return 2


def run_args_error(rerun, purpose, reason):
    if rerun is not None and not rerun.strip():
        return '--rerun needs a reason'
    if reason is not None and not reason.strip():
        return '--reason needs text'
    if purpose and reason:
        return 'give either --purpose or --reason, not both'
    return None


def purpose_flags(purpose, reason):
    if reason:
        return ('--reason', reason.strip())
    return ('--purpose', purpose) if purpose else ()


def command_words(argv):
    if len(argv) != 1:
        return list(argv)
    try:
        return shlex.split(argv[0])
    except ValueError:
        return None


def registered_match(cwd, argv):
    """(the registered full suite argv runs in cwd, whether it is in its registered form)"""
    root = repo_root(cwd)
    if root is None:
        return None, False
    try:
        suites = read_full_suites(load_registry(cwd) or {})
    except ValueError:
        return None, False
    here = rel_cwd(root, cwd)
    suites = [s for s in suites if rel_cwd(root, suite_cwd(root, s)) == here]
    exact = next((s for s in suites
                  if len(argv) == 1 and normalize_command(argv) == s['command']), None)
    if exact:
        return exact, True
    words = command_words(argv)
    return next((s for s in suites if words and words == command_words([s['command']])), None), False


def new_tests_refused(root, purpose):
    """2 when this change adds test files no rule of the affected-test map selects, so that a
    full suite would run for nothing: `affected` refuses them before the merge, and the rule
    added then changes the fingerprint of every suite. A release is only told. A map that
    cannot be read or compared is left to `affected`."""
    registry = load_registry(root) or {}
    if not is_mapped(registry):
        return None
    try:
        amap = read_map(registry)
        base, _ = change_base(root, None, amap['branch'])
    except (ValueError, RuntimeError):
        return None
    changed = changed_files(root, base)
    if not changed:
        return None
    missing = unselected_new_tests(root, base, changed, amap,
                                   select_tests(root, changed, amap, base)[0])
    # A hotfix starts from a release branch: what that already holds is not new either.
    for branch in ('preview', 'production') if amap['release'] and missing else ():
        try:
            start, _ = change_base(root, None, amap['release'][branch])
        except RuntimeError:
            continue
        held = set(git_paths(['ls-tree', '-r', '--name-only', start], root))
        missing = [path for path in missing if path not in held]
    if not missing:
        return None
    warn_unselected(missing)
    if purpose == 'release':
        warn('the release run goes on; add the rules before the next merge')
        return None
    warn('nothing ran: a rule added after the full suites changes their fingerprints and they '
         'would all have to run again. Add the rules first, commit them, then run this again')
    return 2


def cmd_run(rerun, purpose, reason, argv, new_tests_checked=False):
    error = run_args_error(rerun, purpose, reason)
    if error:
        warn(error)
        return 2
    flags = purpose_flags(purpose, reason)
    if reason:
        purpose = 'reason'
    if purpose is None and is_mapped(load_registry(Path.cwd()) or {}):
        warn('this project has an affected-test map, so a full suite needs a purpose. '
             'For the tests this change affects, run instead:\n'
             f'  {affected_command()}\n'
             f'After a batch is merged: {post_merge_command()}\n'
             'For a full suite, add one after `run`: --purpose release (before a release) or '
             '--reason "<why the full suite is needed>"')
        return 2
    refused = post_merge_refused(purpose)
    if refused:
        return refused
    if refusal := rerun_refused(Path.cwd(), argv, rerun, purpose):
        warn(refusal)
        return 2
    suite, exact = registered_match(Path.cwd(), argv)
    if suite and not new_tests_checked:
        refused = new_tests_refused(repo_root(Path.cwd()), purpose)
        if refused:
            return refused
    if suite and not exact:
        warn('this is the registered full suite written in another form, so its result will '
             'not be accepted by the push and install checks. The registered form:\n'
             f"  {gate_command(suite['command'], flags)}\n"
             'or run every registered full suite with: suite-gate.py run --registered '
             '--purpose <purpose>')
    extra = {'purpose': purpose, 'purpose_reason': reason.strip() if reason else None}
    gate = Gate(argv, Path.cwd(), rerun.strip() if rerun else None, load_config(), extra)
    return _guarded(lambda: _drive(gate, gate.run))


def start_registered(suite, cwd, flags, started, relay):
    argv = [sys.executable, str(SCRIPT), 'run', '--new-tests-checked', *flags, '--',
            suite['command']]
    pipe = subprocess.PIPE if relay else None
    # No signal between starting it and listing it in started with its output read; a
    # failure after Popen leaves it in started, for stop_registered.
    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    end_with_parent, unblock = _end_with_parent(), _child_setup({})
    try:
        child = subprocess.Popen(argv, cwd=cwd, stdout=pipe, stderr=pipe, start_new_session=True,
                                 preexec_fn=lambda: (end_with_parent(), unblock()))
        child.relays = []  # the relay threads that started
        started.append(child)
        if relay:
            prefix = f"[{suite['cwd']}] ".encode()
            for stream, out in ((child.stdout, sys.stdout.buffer), (child.stderr, sys.stderr.buffer)):
                thread = threading.Thread(target=relay_lines, args=(stream, out, prefix), daemon=True)
                thread.start()
                child.relays.append(thread)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
    return child


def wait_registered(child):
    code = child.wait()
    for thread in child.relays:
        thread.join()
    return 128 - code if code < 0 else code


def stop_registered(started, signum):
    for sig in SIGNALS:
        signal.signal(sig, signal.SIG_IGN)
    running = [child for child in started if child.poll() is None]
    if running:
        warn(f'stopping {len(running)} running suite(s)')
    for child in running:
        child.send_signal(signum)
    for child in started:
        # A pipe whose relay never started would fill up unread and hold the child.
        for stream in (child.stdout, child.stderr)[len(child.relays):]:
            if stream:
                stream.close()
        wait_registered(child)


def cmd_run_registered(names, rerun, purpose, reason):
    error = run_args_error(rerun, purpose, reason)
    if error:
        warn(error)
        return 2
    if not purpose and not reason:
        warn(f'run --registered needs a purpose: add {PURPOSE_CHOICES}')
        return 2
    refused = post_merge_refused(purpose)
    if refused:
        return refused
    root = repo_root(Path.cwd())
    if root is None:
        warn('run --registered: not in a Git work tree')
        return 2
    commit = head_commit(root)
    if commit is None:
        warn('run --registered: HEAD is not a commit yet')
        return 2

    def named(suite, name):
        return name.strip() == suite['command'] or dir_key(name) == suite['cwd']

    def run_suites(checkout, checkouts):
        registry = load_registry(checkout) or {}
        try:
            suites = read_full_suites(registry)
        except ValueError as exc:
            warn(f'run --registered: {exc}')
            return 2
        refused = new_tests_refused(checkout, purpose)
        if refused:
            return refused
        unknown = [n for n in names if not any(named(s, n) for s in suites)]
        if unknown:
            warn(f"run --registered: no registered full suite {', '.join(unknown)}; the "
                 'registered ones (name one by its directory or command):')
            for suite in suites:
                warn(f"  {suite['cwd']}: {suite['command']}")
            return 2
        if names:
            suites = [s for s in suites if any(named(s, n) for n in names)]
        # Compare all paths in the same pristine worktree, before any suite can change it.
        directories = [suite_cwd(checkout, suite).resolve() for suite in suites]
        files = ignored_files(root, include_patterns(registry))
        inputs = None
        if files:
            # Keep the captured inputs outside the worktrees that preparation and tests can edit.
            old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
            try:
                inputs = Path(checkouts.enter_context(
                    tempfile.TemporaryDirectory(prefix='inputs-', dir=state_dir())))
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
            copy_checkout_inputs(root, inputs, files)
            copy_checkout_inputs(inputs, checkout, files)
        flags = (*purpose_flags(purpose, reason), *(('--rerun', rerun.strip()) if rerun else ()))
        started, results, prepare = [], [], functools.cache(prepare_dependencies)
        occupied = {checkout: []}
        try:
            for suite, directory in zip(suites, directories):
                warn(f"full suite in {suite['cwd']}: {suite['command']}")
                target = next((path for path, dirs in occupied.items()
                               if all(not (directory.is_relative_to(d) or d.is_relative_to(directory))
                                      for d in dirs)), None)
                if target is None:
                    # Register cleanup before a signal can interrupt entering the worktree.
                    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
                    try:
                        target = checkouts.enter_context(head_checkout(root, commit))
                    finally:
                        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
                    if inputs is not None:
                        copy_checkout_inputs(inputs, target, files)
                    occupied[target] = []
                # Preparation can leave files behind even when it fails.
                occupied[target].append(directory)
                cwd = suite_cwd(target, suite)
                prep_failure = prepare(cwd)
                if not prep_failure and (rerun or not reusable_record(
                        fingerprint(cwd, [suite['command']])['fingerprint'])):
                    prep_failure = missing_here(target, cwd)
                if prep_failure:
                    prepare_failed(suite['cwd'], prep_failure)
                    results.append((suite, None))
                    continue
                try:
                    child = start_registered(suite, cwd, flags, started, len(suites) > 1)
                except OSError as exc:
                    warn(f"not run: {suite['cwd']} could not start ({exc}); this is not a "
                         'test result')
                    child = None
                results.append((suite, child))
            codes = [2 if child is None else wait_registered(child) for _, child in results]
        except BaseException as exc:
            # Whatever ends this early, the started suites stop before the checkout goes.
            stop_registered(started, exc.signum if isinstance(exc, Interrupted)
                            else signal.SIGTERM)
            raise
        if len(suites) > 1:
            for (suite, child), code in zip(results, codes):
                outcome = ('not run' if child is None else 'passed' if code == 0
                           else f'exit {code}')
                warn(f"{suite['cwd']}: {outcome}")
        return next((code for code in codes if code), 0)

    def body():
        with head_checkout(root, commit) as checkout, contextlib.ExitStack() as checkouts:
            return run_suites(checkout, checkouts)
    return _guarded(body)
