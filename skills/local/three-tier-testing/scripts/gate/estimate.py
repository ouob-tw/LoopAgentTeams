"""`estimate`: the expected wait for the full suites of a commit.

It answers in tens of milliseconds, so what works out fingerprints (release, fingerprint) is
imported only for a commit not seen before."""

import copy
import importlib.util
import json
import os
import re
import time
from datetime import datetime
from pathlib import Path

from .common import fmt_seconds, git, warn
from .config import REGISTRY_NAME
from .storage import (
    StateNotReady, database, estimate_plan, last_pass_duration, reusable_record, with_state)


def locate(revision):
    """(work tree root, shared Git directory, commit) of a revision here, None for the parts
    Git cannot tell. One Git call for all of them."""
    asked = ['--show-toplevel', '--git-common-dir']
    result = git(['rev-parse', *asked, revision + '^{commit}'], Path.cwd())
    found = result.stdout.splitlines()
    if result.returncode or len(found) != 3 or not re.fullmatch('[0-9a-f]{40,64}', found[2]):
        found = git(['rev-parse', *asked], Path.cwd()).stdout.splitlines() + [None]
        if len(found) != 3:
            return None, None, None
    return Path(found[0]), str((Path.cwd() / found[1]).resolve()), found[2]


def gate_code():
    """A digest of the gate's own code: another version may work out another fingerprint. It is
    the one Python checks its own bytecode by; hashlib takes longer to load than all of this."""
    folder = os.path.dirname(__file__)
    names = sorted(name for name in os.listdir(folder) if name.endswith('.py'))
    texts = [Path(folder, name).read_bytes() for name in names]
    return importlib.util.source_hash('\0'.join(names).encode() + b'\0'.join(texts)).hex()


def suites_of_commit(root, common, commit):
    """[{cwd, command, fingerprint, profile_key}] of the full suites a push of commit needs.

    Remembered only when the commit alone decides them: its own registry says which suites
    there are and adds no work tree files (`fingerprint_include`). So neither uncommitted
    changes nor the work tree's registry can make a remembered answer wrong. The key has the
    rest: the work tree, its repository and the gate's code. A suite directory that is a
    symbolic link in the work tree changes the path in the fingerprint, so then nothing is
    remembered or taken from memory."""
    def work_out(registry):
        from .config import read_full_suites
        from .fingerprint import suite_key
        from .release import suite_fingerprint
        return [{'cwd': suite['cwd'], 'command': suite['command'], 'profile_key': suite_key(root, suite),
                 'fingerprint': suite_fingerprint(root, registry, suite, commit)}
                for suite in read_full_suites(registry)]

    def in_place(suites):
        real = os.path.realpath(root)
        return all(os.path.realpath(root / s['cwd']) == os.path.normpath(os.path.join(real, s['cwd'])) for s in suites)

    def fixed():
        from .config import base_registry, include_patterns
        registry = base_registry(root, commit)
        if not isinstance(registry, dict) or include_patterns(registry):
            return None
        plan = work_out(registry)
        return plan if in_place(plan) else None
    plan = estimate_plan(json.dumps([str(root), common, commit, gate_code()]), fixed)
    if plan is None or not in_place(plan):
        from .release import release_registry
        plan = work_out(release_registry(root, commit))
    return plan


def has_registry(root):
    """Whether the work tree has a readable registry, without the affected-test map files."""
    try:
        return isinstance(json.loads((root / REGISTRY_NAME).read_text()), dict)
    except (OSError, ValueError):
        return False


def cmd_estimate(commit):
    """The expected wait for a preview: the last passing duration of each full suite still to
    run, after the runs holding or waiting for a slot now."""
    root, common, commit = locate(commit or 'HEAD')
    if not root or not has_registry(root):
        warn(f'estimate: no {REGISTRY_NAME} in this Git work tree')
        return 2
    if not commit:
        warn('estimate: unknown commit')
        return 2
    try:
        with database():
            return _estimate(suites_of_commit(root, common, commit))
    except StateNotReady as exc:
        warn(str(exc))
        return 2


def _estimate(suites):
    total, unknown = 0, 0
    for suite in suites:
        name = f"{suite['cwd']}: {suite['command']}"
        if reusable_record(suite['fingerprint']):
            print(f'{name}: already passed')
            continue
        seconds = last_pass_duration(key=suite['profile_key'])
        if seconds is not None:
            total += seconds
            print(f'{name}: about {fmt_seconds(seconds)}')
        else:
            unknown += 1
            print(f'{name}: no passing record, time unknown')
    running, waiting = with_state(lambda state: copy.deepcopy((state['slots'], state['waiters'])))
    held = [(h, last_pass_duration(command=h.get('command'))) for h in running]
    queued = [last_pass_duration(command=h.get('command')) for h in waiting]
    queue_unknown = any(t is None for _, t in held) or None in queued
    queue = (max((max(0, t - (time.time() - h.get('since', time.time()))) for h, t in held
                  if t is not None), default=0) + sum(t or 0 for t in queued))
    counts = f'queued now: {len(running)} running, {len(waiting)} waiting'
    if queue_unknown:
        print(f'{counts}, their time cannot be estimated (no passing record)')
    else:
        print(f'{counts}, about {fmt_seconds(queue)}')
    if (unknown or queue_unknown) and not total + queue:
        print('expected wait: cannot be estimated, no passing record of the earlier times')
        return 0
    from zoneinfo import ZoneInfo
    done = datetime.fromtimestamp(time.time() + total + queue, ZoneInfo('Asia/Taipei'))
    print(f'expected wait: up to {fmt_seconds(total + queue)}, ready about {done:%H:%M} Asia/Taipei'
          + (f' (plus {unknown} suite(s) with unknown time)' if unknown else '')
          + (' (plus queued runs with unknown time)' if queue_unknown else ''))
    return 0
