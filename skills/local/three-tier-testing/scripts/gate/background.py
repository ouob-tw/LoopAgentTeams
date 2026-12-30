"""The timer that fills in missing full-suite passes of the integration branch."""

import copy
import difflib
import fcntl
import functools
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

from .common import ENTRY, fmt_seconds, git, now_iso, project_root, repo_root, warn
from .config import (
    REGISTRY_NAME, base_registry, load_config, load_registry, read_full_suites, read_release_flow,
    suite_cwd)
from .fingerprint import profile_key, suite_key
from .release import suite_fingerprint
from .runner import (
    Gate, _drive, _guarded, clean_checkout, copy_included, prepare_dependencies, prepare_failed)
from .storage import read_records, reusable_record, state_dir, with_state
from .tracker import create_ticket, gh, post_ticket, read_tracker

BACKGROUND_STALE_SECONDS = 24 * 3600  # a suite runs when its last pass is older than this
FAILURE_LABEL = 'suite-failure'
FAILURE_TITLE = 'Background full suite failed'
UNIT_CREATED = '# suite-gate created this file; uninstall-background removes it.\n'


def parse_time(text):
    try:
        return datetime.fromisoformat(text).timestamp()
    except (TypeError, ValueError):
        return None


def last_pass(records, key):
    times = [parse_time(r.get('finished') or r.get('time')) for r in records
             if not r.get('kind') and r.get('reusable') and r.get('profile_key') == key]
    return max((t for t in times if t is not None), default=None)


def background_lock(root):
    directory = state_dir() / 'background'
    directory.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha256(profile_key(root, '.', '')['repo'].encode()).hexdigest()[:16]
    lock = open(directory / f'{name}.lock', 'a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        return None
    return lock


def background_plan(root, registry, commit):
    records = read_records()
    attempts = with_state(lambda state: copy.deepcopy(state.get('background', {})))
    plan = []
    for suite in read_full_suites(registry):
        fp = suite_fingerprint(root, registry, suite, commit)
        key = suite_key(root, suite)
        attempt = attempts.get(json.dumps(key, sort_keys=True)) or {}
        passed = last_pass(records, key)
        if reusable_record(fp):
            why = 'this content already passed'
        elif registry.get('release_flow') is not None:
            why = None  # the nightly run skips only content that passed
        elif attempt.get('fingerprint') == fp and attempt.get('result') == 'failed':
            why = f"the background run on this content failed at {attempt.get('time')}"
        elif passed is not None and time.time() - passed <= BACKGROUND_STALE_SECONDS:
            why = (f'it passed {fmt_seconds(time.time() - passed)} ago, within '
                   f'{BACKGROUND_STALE_SECONDS // 3600} hours')
        else:
            why = None
        plan.append((suite, fp, why))
    return plan


def failure_ticket(root, suite, commit, fp, code, gate, schedule):
    project = project_root(root).name
    title = f"{FAILURE_TITLE}: {project} ({suite['cwd']}) {suite['command']}"[:250]
    record = gate.record if gate else None
    facts = [f"- Project: {project}", f"- Directory: {suite['cwd']}",
             f"- Command: `{suite['command']}`", f'- Commit: {commit}',
             f'- Fingerprint: {fp}', f'- Exit code: {code}', f"- Time: {now_iso()}"]
    if record and record.get('content_changed'):
        facts.append('- The tests changed tracked files during the run, so it does not count '
                     'as a pass')
    tail = (record or {}).get('output_tail')
    if tail:
        facts += ['', 'Output tail:', '', '```', tail.rstrip(), '```']
    elif gate is None:
        facts.append('- The suite did not run: preparing its directory failed')
    look = f'`suite-gate.py status --fingerprint {fp[:12]}` on the host has the record.'
    body = '\n'.join([f'The {schedule} background full suite failed on the integration branch, '
                      'after rerunning the failed tests once.', '', *facts, '', look,
                      'Close this ticket when the suite passes again.'])
    comment = '\n'.join(['The background full suite failed again.', '', *facts, '', look])
    return title, body, comment


def report_failure(root, registry, suite, key, commit, fp, code, gate):
    tracker = read_tracker(registry)
    if tracker is None:
        warn(f'no tracker (`cleanup.github_repo` in {REGISTRY_NAME}): the failure is kept '
             'in the gate state and `suite-gate.py status` lists it')
        return None

    def unlabelled(exc):
        warn(f'opening the ticket with the {FAILURE_LABEL} label failed ({exc}); opening it '
             'without a label, found again by its title')
        return True
    schedule = 'hourly' if registry.get('release_flow') is None else 'nightly'
    title, body, comment = failure_ticket(root, suite, commit, fp, code, gate, schedule)
    issue_key = json.dumps([tracker['repo'], key])
    opened = with_state(lambda state: state.get('background_issues', {}).get(issue_key))
    try:
        done, url, number = post_ticket(
            tracker, opened, ['--search', f'"{FAILURE_TITLE}" in:title'], 100, comment,
            lambda: create_ticket(tracker, title, body, [], FAILURE_LABEL, unlabelled), title=title)
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        warn(f"the tracker {tracker['repo']} could not be updated ({exc}); "
             '`suite-gate.py status` lists the failure')
        return None
    if number is not None:
        def remember(state):
            state.setdefault('background_issues', {})[issue_key] = number
        with_state(remember)
    warn(f'suite failure ticket: {done} {url}')
    return url


def run_background_suite(root, checkout, registry, suite, commit, fp, prepare):
    for step in (['reset', '-q', '--hard'], ['clean', '-fdq']):
        result = git(step, checkout)
        if result.returncode != 0:
            raise RuntimeError(f'git {step[0]} in the checkout failed: {result.stderr.strip()}')
    cwd = suite_cwd(checkout, suite)
    gate = None
    reason = prepare(cwd)
    if reason:
        prepare_failed(suite['cwd'], reason)
        code = 2
    else:
        gate = Gate([suite['command']], cwd, None, load_config(), {'purpose': 'background'})
        code = _drive(gate, gate.run)
        if code == 0 and gate.record and gate.record.get('content_changed'):
            warn('the tests changed tracked files, so this pass is not reusable; counted as '
                 'a failure')
            code = 1
        if gate.me['fingerprint'] and gate.me['fingerprint'] != fp:
            warn('the suite ran on other content than planned (an ignored file changed); '
                 'the attempt is kept for the content it ran on')
            fp = gate.me['fingerprint']
    key = json.dumps(suite_key(root, suite), sort_keys=True)
    attempt = {'project': str(project_root(root)), 'rel_cwd': suite['cwd'],
               'command': suite['command'], 'commit': commit, 'fingerprint': fp,
               'time': now_iso(), 'result': 'failed' if code else 'passed', 'exit_code': code, 'ticket': None}
    if code:
        attempt['ticket'] = report_failure(root, registry, suite, key, commit, fp, code, gate)

    def store(state):
        state.setdefault('background', {})[key] = attempt
    with_state(store)
    return code


def cmd_background(repo):
    root = repo_root(Path(repo))
    if root is None:
        warn(f'background: {repo} is not a Git work tree')
        return 2
    branch = (load_registry(root) or {}).get('integration_branch')
    if not isinstance(branch, str) or not branch:
        warn(f'background: {root / REGISTRY_NAME} names no integration_branch')
        return 2
    lock = background_lock(root)
    if lock is None:
        print(f'suite-gate background: another background run of {root} is going; done')
        return 0
    with lock:
        result = git(['rev-parse', '--verify', '--quiet', f'refs/heads/{branch}^{{commit}}'], root)
        if result.returncode != 0:
            warn(f'background: no local branch {branch}')
            return 2
        commit = result.stdout.strip()
        registry = base_registry(root, commit)
        try:
            plan = background_plan(root, registry or {}, commit)
        except (RuntimeError, ValueError) as exc:
            warn(f'background: {branch} at {commit[:12]}: {exc}')
            return 2
        warn(f'background: {branch} at {commit[:12]}')
        for suite, _fp, why in plan:
            warn(f"  {suite['cwd']}: {suite['command']}: "
                 + (f'not run, {why}' if why else 'runs'))
        due = [(suite, fp) for suite, fp, why in plan if why is None]
        if not due:
            return 0

        def body():
            with clean_checkout(root, commit) as checkout:
                copy_included(root, checkout, registry)
                prepare, code = functools.cache(prepare_dependencies), 0
                for suite, fp in due:
                    result = run_background_suite(root, checkout, registry, suite, commit, fp, prepare)
                    code = code or result
                return code
        return _guarded(body)


def unhandled_background(state, records):
    out = []
    for key, attempt in (state.get('background') or {}).items():
        if attempt.get('result') != 'failed' or attempt.get('ticket'):
            continue
        passed = last_pass(records, json.loads(key))
        failed = parse_time(attempt.get('time'))
        if passed is None or failed is None or passed < failed:
            out.append(attempt)
    return out


def unit_paths(root):
    base = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'systemd/user'
    slug = re.sub(r'[^A-Za-z0-9]+', '-', root.name).strip('-') or 'repo'
    name = f"suite-gate-background-{slug}-{hashlib.sha256(str(root).encode()).hexdigest()[:8]}"
    return base / f'{name}.service', base / f'{name}.timer'


def systemd_word(word):
    escaped = word.replace('\\', '\\\\').replace('"', '\\"')
    return '"' + escaped.replace('%', '%%').replace('$', '$$') + '"'


def unit_texts(root, uv, nightly=False):
    command = ' '.join(systemd_word(w) for w in [uv, 'run', '--no-project', 'python',
                                                  ENTRY, 'background',
                                                  '--repo', str(root)])
    path = os.environ.get('PATH', '').replace('%', '%%').replace('\\', '\\\\') \
        .replace('"', '\\"')
    head = (UNIT_CREATED + '# Added by suite-gate.py install-background.\n[Unit]\n'
            f'Description=suite-gate background full suites of {root}\n')
    service = (head + '\n[Service]\nType=oneshot\nNice=10\n'
               f'Environment="PATH={path}"\nExecStart={command}\n')
    # A nightly run missed while the host was off is not made up during the day.
    when = ('OnCalendar=*-*-* 04:30:00 Asia/Taipei\nPersistent=false' if nightly
            else 'OnCalendar=hourly\nPersistent=true')
    timer = (head + f'\n[Timer]\n{when}\n\n'
             '[Install]\nWantedBy=timers.target\n')
    return service, timer


def systemctl(*args):
    result = subprocess.run(['systemctl', '--user', *args], capture_output=True, text=True,
                            stdin=subprocess.DEVNULL, timeout=60)
    if result.returncode != 0:
        raise RuntimeError(f"systemctl --user {' '.join(args)} failed: "
                           f"{result.stderr.strip() or f'exit {result.returncode}'}")


def ensure_failure_label(registry):
    tracker = read_tracker(registry)
    if tracker is None:
        print(f'No tracker (`cleanup.github_repo` in {REGISTRY_NAME}): no label created; '
              '`suite-gate.py status` lists background failures')
        return
    try:
        gh(['label', 'create', FAILURE_LABEL, '--color', 'B60205', '--description',
            'A background full suite failed'], tracker)
        print(f"Created the {FAILURE_LABEL} label in {tracker['repo']}")
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        if 'already exists' in str(exc):
            print(f"The {FAILURE_LABEL} label already exists in {tracker['repo']}")
        else:
            warn(f'could not create the {FAILURE_LABEL} label ({exc}); failure tickets are '
                 'then opened without it and found by title')


def cmd_background_configure(action, repo, preview):
    root = repo_root(Path(repo))
    if root is None:
        raise ValueError(f'{repo} is not a Git work tree')
    root = root.resolve()
    registry = None
    if action == 'install':
        registry = load_registry(root)
        if registry is None:
            raise ValueError(f'no {REGISTRY_NAME} at {root}: the background run is only for '
                             'repos with a registry')
        read_full_suites(registry)
        nightly = read_release_flow(registry) is not None
        if not isinstance(registry.get('integration_branch'), str) \
                or not registry['integration_branch']:
            raise ValueError(f'{root / REGISTRY_NAME} names no integration_branch; the '
                             'background run tests that branch')
        uv = shutil.which('uv')
        if uv is None:
            raise ValueError('uv is not on PATH; the timer runs the gate with it')
        texts = unit_texts(root, uv, nightly)
    paths = unit_paths(root)
    befores = [p.read_text() if p.exists() else None for p in paths]
    for path, before in zip(paths, befores):
        if before is not None and UNIT_CREATED not in before:
            raise ValueError(f'{path} exists and suite-gate did not create it; it was left '
                             'unchanged')
    afters = texts if action == 'install' else (None, None)
    timer = paths[1].name
    if afters == tuple(befores):
        print(f'No changes: {paths[0]}, {paths[1]}')
    else:
        for path, before, after in zip(paths, befores, afters):
            print(''.join(difflib.unified_diff((before or '').splitlines(True), (after or '').splitlines(True),
                                               fromfile=str(path), tofile=str(path))), end='')
        if preview:
            print(f'Would run: systemctl --user daemon-reload; systemctl --user '
                  f"{'enable --now' if action == 'install' else 'disable --now'} {timer}")
            return 0
        if action == 'uninstall' and befores[1] is not None:
            systemctl('disable', '--now', timer)
        for path, after in zip(paths, afters):
            if after is None:
                path.unlink(missing_ok=True)
            else:
                # Not write_file: its backup would sit among the user's unit files.
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(after)
        systemctl('daemon-reload')
        if action == 'install':
            systemctl('enable', '--now', timer)
        print(f"{'Installed' if action == 'install' else 'Removed'} {timer}")
    if action == 'install' and not preview:
        ensure_failure_label(registry)
    return 0
