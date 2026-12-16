#!/usr/bin/env python3
"""Close hcom agents by name and check that each one is really gone.

For each agent: read its Herdr pane from `hcom list --json` (launch_context.pane_id), run
`hcom kill`, fall back to `hcom stop` when hcom has no tracked PID (agents hcom did not
launch itself, e.g. from the board), close the pane when it is still open, then check that
the name left `hcom list` and the pane left Herdr. A pane is closed only when it is tied to
the agent: hcom recorded it for that agent, Herdr still has it, and no other listed agent
and not the caller sits in it. Prints one line per agent and exits 1 when anything is left.

Usage: close-agent.py agents --name <caller> <agent>... | tag:<tag>
"""
import argparse
import importlib.util
import os
from pathlib import Path
import json
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import reaper

VERIFY_WAIT = 10   # seconds to wait for the name and pane to disappear
POLL = 0.5

clock, sleep = time.monotonic, time.sleep


def run(command, timeout=30):
    """Run a command; return (exit code, stdout + stderr)."""
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as error:
        return 1, str(error)
    return done.returncode, done.stdout + done.stderr


def hcom(*args):
    return run(['hcom', *args])


def herdr(*args):
    return run(['herdr', *args], timeout=10)


def listed(caller):
    """Return the `hcom list --json` rows by name, or None when hcom cannot be read."""
    code, out = hcom('list', '--json', '--name', caller)
    try:
        return {row['name']: row for row in json.loads(out)} if code == 0 else None
    except (ValueError, KeyError, TypeError):
        return None


def pane_of(row):
    return ((row or {}).get('launch_context') or {}).get('pane_id')


def pane_open(pane):
    """True when Herdr has the pane, False when it reports pane_not_found, None otherwise."""
    code, out = herdr('pane', 'get', pane)
    if code == 0:
        return True
    return False if 'pane_not_found' in out else None


def tie(name, rows, caller):
    """Return (pane, reason): the pane to close, or None and why it is not tied."""
    pane = pane_of(rows[name])
    if name == caller:
        return None, 'the agent is the caller itself'
    if not pane:
        return None, 'no Herdr pane recorded in hcom list'
    sharers = sorted(other for other, row in rows.items() if other != name and pane_of(row) == pane)
    if caller in sharers:
        return None, f'pane {pane} is the caller\'s own pane'
    if sharers:
        return None, f"pane {pane} is also recorded for {', '.join(sharers)}"
    return pane, None


def kill(name, caller):
    """Return ('killed' | 'no-pid' | 'failed', hcom output)."""
    code, out = hcom('kill', name, '--json', '--name', caller)
    if code == 0:
        return 'killed', out
    return ('no-pid' if 'No tracked PID' in out else 'failed'), out


def same_launch(original, current):
    return current is not None and all(original.get(key) == current.get(key)
                                       for key in ('session_id', 'launch_context'))


def close(name, rows, caller):
    """Close one agent; return (ok, report line)."""
    pane, untied = tie(name, rows, caller)
    if untied and (name == caller or pane_of(rows[name])):
        # hcom kill closes the recorded pane itself, so an untied pane stops the whole close.
        return False, f'{name}: not closed: {untied}'
    how, out = kill(name, caller)
    if how == 'no-pid':
        current = listed(caller)
        if not current or not same_launch(rows[name], current.get(name)) or tie(name, current, caller) != (pane, untied):
            return False, f'{name}: not stopped: cannot confirm the original launch and pane'
        code, out = hcom('stop', name, '--name', caller)
        how = 'stopped' if code == 0 else 'failed'
    error = None
    if how == 'failed':
        error = out.strip()[:300]
    elif pane and pane_open(pane):
        current = listed(caller)
        if current is None or any(pane_of(row) == pane for row in current.values()):
            error = f'cannot confirm pane {pane} is unclaimed'
        else:
            code, out = herdr('pane', 'close', pane)
            if code:
                error = f'herdr pane close {pane} failed: {out.strip()[:200]}'

    # A failed or timed-out command may still have taken effect, so always check what is left.
    end = clock() + VERIFY_WAIT
    while True:
        rows_now = listed(caller)
        name_left = rows_now is None or name in rows_now
        pane_state = pane_open(pane) if pane else False
        if not (name_left or pane_state is not False) or clock() >= end:
            break
        sleep(POLL)
    left = []
    if name_left:
        left.append('name still in hcom list' if rows_now is not None else 'hcom list unreadable')
    if pane_state:
        left.append(f'pane {pane} still open')
    elif pane_state is None:
        left.append(f'pane {pane} state unreadable in Herdr')
    if untied:
        left.append(f'pane not checked: {untied}')
    if error:
        return False, f"{name}: {how}: {error}; left: {'; '.join(left) or 'nothing'}"
    if left:
        return False, f"{name}: {how}; left: {'; '.join(left)}"
    return True, f'{name}: {how}; name gone from hcom list; pane {pane} gone from Herdr'


def agents(args):
    rows = listed(args.name)
    if rows is None:
        print('close-agent: cannot read hcom list --json', file=sys.stderr)
        return 1

    def resolve(target):
        if target in rows:
            return target
        matches = [n for n, row in rows.items() if row.get('tag') and n == f"{row['tag']}-{target}"]
        if len(matches) > 1:
            raise ValueError(f'{target}: ambiguous short name, give a full name: {matches}')
        return matches[0] if matches else target

    names = []
    try:
        caller = resolve(args.name)
        for target in args.agents:
            if target.startswith('tag:'):
                names += sorted(n for n, row in rows.items() if row.get('tag') == target[4:])
            else:
                names.append(resolve(target))
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    if not names:
        print(f"close-agent: no listed agent matches {' '.join(args.agents)}", file=sys.stderr)
        return 1

    failed = False
    for name in dict.fromkeys(names):
        current = listed(args.name)
        if current is None or name not in rows or name not in current:
            ok, line = False, f'{name}: not closed: not in hcom list'
        elif name == caller:
            ok, line = False, f'{name}: not closed: the agent is the caller itself'
        elif not same_launch(rows[name], current[name]):
            ok, line = False, f'{name}: not closed: launch changed'
        else:
            ok, line = close(name, current, args.name)
        print(line)
        failed |= not ok
    return 1 if failed else 0


_spec = importlib.util.spec_from_file_location(
    'spawn_watch', Path(__file__).resolve().parent / 'spawn-watch.py')
watch = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(watch)

DELETED = ' (deleted)'


def kind_of(pid):
    """(kind, hcom name) of a pane whose one foreground process is pid, or None. Both are
    read from the process itself, so a re-check sees a `cd` made since the listing."""
    leftover = watch.leftover_of(pid)
    if leftover:
        return 'hcom', leftover[0]
    try:
        if os.readlink(watch.PROC / str(pid) / 'cwd').endswith(DELETED):
            return 'deleted', None
    except OSError:
        pass
    return None


def why_not_empty(pid, kind, name):
    """Why the pane with this foreground process is not (or no longer) empty, or None."""
    if kind_of(pid) != (kind, name):
        return f'process {pid} is no longer the {kind} shell it was'
    return watch.idle_shell(pid)


def candidates(own):
    """Rows (pane, kind, cwd, name, why) of panes of either kind, or None when herdr or hcom
    cannot be read; why is None for an empty pane."""
    code, out = watch.herdr('pane', 'list')
    rows = watch.listing()
    try:
        panes = json.loads(out)['result']['panes'] if code == 0 else None
    except (ValueError, KeyError, TypeError):
        panes = None
    if panes is None or rows is None:
        return None
    recorded = {(row.get('launch_context') or {}).get('pane_id') for row in rows.values()}
    found = []
    for pane in panes:
        pane_id, cwd = pane.get('pane_id'), str(pane.get('cwd') or '')
        if not pane_id or pane_id == own or pane_id in recorded:
            continue
        code, out = watch.herdr('pane', 'process-info', '--pane', pane_id)
        try:
            pids = [int(process['pid']) for process in
                    json.loads(out)['result']['process_info']['foreground_processes']]
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if len(pids) != 1 or not (kind := kind_of(pids[0])):
            continue
        found.append((pane_id, kind[0], cwd, kind[1], why_not_empty(pids[0], *kind)))
    return found


def panes(args):
    own = os.environ.get('HERDR_PANE_ID')
    found = candidates(own)
    if found is None:
        print('empty-panes: cannot read herdr pane list or hcom list --json', file=sys.stderr)
        return 1
    for pane, kind, cwd, name, why in found:
        verdict = f'kept: {why}' if why else 'empty'
        if args.close and not why:
            outcome, reason = watch.guarded_close(
                pane, lambda pid: why_not_empty(pid, kind, name))
            verdict = {'closed': 'closed', 'gone': 'gone',
                       'stuck': 'kept: herdr pane close ran but Herdr still shows the pane',
                       'kept': f'kept: {reason}'}[outcome]
        print('\t'.join((pane, kind, cwd, name or '-', verdict)))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description='Close agents, empty panes and confirmed leftovers')
    sub = parser.add_subparsers(dest='action', required=True)
    one = sub.add_parser('agents', help='Close agents by name or exact tag')
    one.add_argument('--name', required=True, help="the caller's HCOM name")
    one.add_argument('agents', nargs='+', help='agent names or tag:<tag>')
    one.set_defaults(handler=agents)
    empty = sub.add_parser('panes', help='List or close verified empty panes')
    empty.add_argument('--close', action='store_true', help='recheck and close each empty pane')
    empty.set_defaults(handler=panes)
    reaper.register(sub)
    args = parser.parse_args(argv)
    try:
        return args.handler(args)
    except (reaper.Failure, OSError, ValueError, TypeError, KeyError) as error:
        print(f'Cleanup stopped. Check HCOM and shared reaper state: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
