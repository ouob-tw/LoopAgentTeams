"""The GitHub tickets the gate writes, and the test-cleanup windows that call for one."""

import json
import re
import subprocess
from pathlib import Path

from .common import Interrupted, cleanup_policy, now_iso, project_root, rel_cwd, repo_root, warn
from .config import REGISTRY_NAME, is_registered_suite, load_registry
from .shell import normalize_command
from .storage import StateNotReady, with_state

CLEANUP_LATEST = 5       # the median is taken over at most this many latest passes
CLEANUP_LABEL = 'test-cleanup'
CLEANUP_READY_LABEL = 'ready-for-agent'  # also put on a ticket the gate opens
CLEANUP_SLOWEST = 10     # test files listed on the cleanup ticket
TRACKER_TIMEOUT = 10


def unit_key(project, rel, command):
    return json.dumps([str(project), rel, command])


def new_window(unit, baseline=None):
    unit.update(last_cleanup=cleanup_policy.today().isoformat(), window_start=now_iso(), baseline=baseline,
                baseline_source='given' if baseline else None, samples=[], sample_count=0,
                slowest=None, flaky={}, commented={})
    return unit


def new_unit(project, rel, command, baseline=None):
    return new_window({'project': str(project), 'rel_cwd': rel, 'command': command, 'acted': None}, baseline)


def add_sample(unit, seconds):
    if unit['baseline'] is None:
        unit['baseline'], unit['baseline_source'] = seconds, 'first pass'
    else:
        unit['samples'] = (unit['samples'] + [seconds])[-CLEANUP_LATEST:]
        unit['sample_count'] += 1


def add_flaky(unit, flaky, time):
    counted = unit.setdefault('flaky', {})
    for entry in flaky:
        for test in entry['tests']:
            seen = counted.setdefault(f"{entry['file']}::{test}",
                                      {'file': entry['file'], 'test': test, 'count': 0})
            seen.update(count=seen['count'] + 1, last=time)


def add_run_details(unit, finished):
    if finished['files']:
        unit['slowest'] = {'time': finished['time'], 'files': list(finished['files'].items())[:CLEANUP_SLOWEST]}
    add_flaky(unit, finished['flaky'], finished['time'])


def count_flaky_in_project(info, flaky, time):
    try:
        project = str(project_root(Path(info['repo'])))

        def update(state):
            for unit in state.get('cleanup', {}).values():
                if unit['project'] == project:
                    add_flaky(unit, flaky, time)
        with_state(update)
    except Interrupted:
        raise
    except Exception as exc:  # the cleanup state must never fail the run
        warn(f'flaky tests not counted for the test cleanup: {exc}')


def read_tracker(registry):
    cleanup = registry.get('cleanup')
    if not isinstance(cleanup, dict):
        return None
    repo, label = cleanup.get('github_repo'), cleanup.get('label', CLEANUP_LABEL)
    if not isinstance(repo, str) or not repo.strip() or not isinstance(label, str) \
            or not label.strip():
        return None
    return {'repo': repo.strip(), 'label': label.strip()}


def gh(args, tracker):
    result = subprocess.run(['gh', *args, '--repo', tracker['repo']], capture_output=True,
                            text=True, stdin=subprocess.DEVNULL, timeout=TRACKER_TIMEOUT)
    if result.returncode != 0:
        detail = (result.stderr.strip().splitlines() or [f'exit {result.returncode}'])[-1]
        raise RuntimeError(f'gh {args[0]} {args[1]} failed: {detail}')
    return result.stdout


def tracker_key(tracker):
    return json.dumps([tracker['repo'], tracker['label']])


def create_ticket(tracker, title, body, labels, optional, refused):
    """Open an issue with labels and the optional label; without the optional one when
    refused(error) says that label is why it failed."""
    command = ['issue', 'create', '--title', title,
               *(word for label in labels for word in ('--label', label))]
    try:
        return gh([*command, '--label', optional, '--body', body], tracker).strip()
    except RuntimeError as exc:
        if not refused(exc):
            raise
    return gh([*command, '--body', body], tracker).strip()


def post_ticket(tracker, opened, search, limit, comment, create, title=None,
                needed=lambda number: True):
    """Comment on the open issue for this, else open one: ('opened', 'commented on' or
    'nothing new for', its URL, its number). It is the issue `opened` while that is open, else
    the first open one `search` lists; with title, only an issue of exactly that title."""
    target, fields = None, 'number,url' if title is None else 'number,title,url'
    if opened is not None:
        issue = json.loads(gh(['issue', 'view', str(opened), '--json', 'state,title,url'], tracker))
        if issue['state'] == 'OPEN' and title in (None, issue.get('title')):
            target = {'number': opened, 'url': issue['url']}
    if target is None:
        found = json.loads(gh(['issue', 'list', '--state', 'open', *search,
                               '--json', fields, '--limit', str(limit)], tracker))
        target = next((i for i in found if title in (None, i.get('title'))), None)
    if target is None:
        url = create()
        number = re.search(r'/issues/(\d+)$', url)
        return 'opened', url, int(number.group(1)) if number else None
    if not needed(target['number']):
        return 'nothing new for', target['url'], target['number']
    gh(['issue', 'comment', str(target['number']), '--body', comment], tracker)
    return 'commented on', target['url'], target['number']


def check_cleanup(finished, command, cwd):
    try:
        _check_cleanup(finished, command, cwd)
    except Interrupted:
        raise
    except Exception as exc:  # the cleanup check must never fail the suite
        warn(f'test cleanup check skipped: {exc}')


def _check_cleanup(finished, command, cwd):
    info = finished['info']
    if not is_registered_suite(cwd, info['rel_cwd'], command):
        return  # only registered full suites have a cleanup window
    project = project_root(Path(info['repo']))
    key = unit_key(project, info['rel_cwd'], command)
    tracker = read_tracker(load_registry(cwd) or {})
    day = cleanup_policy.today().isoformat()

    def update(state):
        unit = state.setdefault('cleanup', {}).setdefault(key, new_unit(project, info['rel_cwd'], command))
        if finished['sample']:
            add_sample(unit, finished['seconds'])
        add_run_details(unit, finished)
        reasons = cleanup_policy.cleanup_due(unit)
        previous = unit['acted']
        claimed = bool(reasons) and tracker is not None and previous != day
        if claimed:
            unit['acted'] = day  # at most one tracker action per unit per day
        opened = state.get('cleanup_issues', {}).get(tracker_key(tracker)) if claimed else None
        return dict(unit), reasons, claimed, previous, opened

    unit, reasons, claimed, previous, opened = with_state(update)
    if not reasons:
        return
    title, body, comment = cleanup_policy.cleanup_ticket(unit, reasons)
    if tracker is None:
        warn('test cleanup is due, and the registry names no tracker (`cleanup.github_repo` '
             f'in {REGISTRY_NAME}). Open a cleanup ticket in this project\'s tracker:\n'
             f'Title: {title}\n{body}')
        return
    if not claimed:
        warn(f"test cleanup is due; the cleanup ticket in {tracker['repo']} was already "
             'updated today')
        return
    def unclaim(state):
        stored = state.get('cleanup', {}).get(key)
        if stored and stored['acted'] == day:
            stored['acted'] = previous

    try:
        done, url, number = post_ticket(
            tracker, opened, ['--label', tracker['label']], 1, comment,
            lambda: create_ticket(tracker, title, body, [tracker['label']], CLEANUP_READY_LABEL,
                                  lambda exc: CLEANUP_READY_LABEL in str(exc)),
            needed=lambda n: cleanup_policy.comment_needed(unit, n))
    except Interrupted:
        raise
    except Exception as exc:
        with_state(unclaim)
        warn(f"test cleanup is due, but the tracker {tracker['repo']} could not be updated "
             f"({exc}). Open or update the open `{tracker['label']}` issue by hand:\n"
             f'Title: {title}\n{body}')
        return
    if done == 'nothing new for':
        with_state(unclaim)
        warn(f'test cleanup is due: no comment on {url}: nothing new since the last one')
        return
    if number is not None:
        snapshot = cleanup_policy.comment_snapshot(unit)

        def remember(state):
            if done == 'opened':
                state.setdefault('cleanup_issues', {})[tracker_key(tracker)] = number
            stored = state.get('cleanup', {}).get(key)
            if stored is not None:
                stored.setdefault('commented', {})[str(number)] = snapshot
        with_state(remember)
    warn(f'test cleanup is due: {done} {url}')


def cmd_cleanup_done(command, baseline):
    if baseline is not None and (command is None or baseline <= 0):
        warn('--baseline needs --command and a number of seconds above 0')
        return 2
    root = repo_root(Path.cwd())
    if root is None:
        warn('not in a Git work tree')
        return 2
    project = project_root(root)
    rel = rel_cwd(root, Path.cwd())
    text = None if command is None else normalize_command([command])
    if text is not None and not is_registered_suite(Path.cwd(), rel, text):
        warn(f'`{text}` is not a registered full suite of this directory, so it has no cleanup window')
        return 2

    def change(state):
        units = state.setdefault('cleanup', {})
        if command is not None:
            key = unit_key(project, rel, text)
            if key not in units:
                units[key] = new_unit(project, rel, text, baseline)
                return [dict(units[key])]
            keys = [key]
        else:
            keys = [k for k, u in units.items() if u['project'] == str(project)]
        return [dict(new_window(units[k], baseline)) for k in keys]

    try:
        done = with_state(change)
    except StateNotReady as exc:
        warn(str(exc))
        return 2
    if not done:
        print(f'No full suite of {project} has run through the gate yet; the first one '
              'starts its cleanup window today.')
        return 0
    for unit in done:
        print(f"New cleanup window for `{unit['command']}` in {unit['project']}/"
              f"{unit['rel_cwd']}: last cleanup {unit['last_cleanup']}, baseline "
              + (cleanup_policy.secs(unit['baseline']) if unit['baseline'] else 'the next passing run'))
    return 0
