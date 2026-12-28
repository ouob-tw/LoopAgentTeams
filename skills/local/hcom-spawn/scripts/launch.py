"""Run one hcom launch, and again when hcom could not start the client for a moment.

hcom names the agent before its client runs. When hcom's database is locked as it records the
client's process, it ends the client and marks the agent `launch_failed`; hcom then exits 1 for
a caller it waits for and 0 for any other, and leaves the agent listed and its Herdr pane at a
shell (seen with hcom 0.7.31). The board judges launches the same way
(board/src/lib/server/launch-retry.ts).
"""
import importlib.util
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

import workspace

spec = importlib.util.spec_from_file_location('spawn_watch', Path(__file__).with_name('spawn-watch.py'))
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)

WAITS = (1, 3, 6)    # seconds before each retry
CHECK = 15           # seconds to wait for hcom to record the client's process or give up
POLL = 0.3
CLEAN_TRIES = 10     # the pane's shell may still be starting, and the lock may hit the cleanup too
CLEAN_POLL = 0.5


def say(text):
    print(f'hcom-spawn: {text}', file=sys.stderr, flush=True)


def transient(reason):
    """True when another try may work: the database was locked, or the client's terminal could
    not be opened, unless the client is missing or may not be run."""
    if re.search('database is locked', reason, re.I):
        return True
    return bool(re.search('Failed to spawn PTY', reason, re.I)) and not re.search(
        'no such file|not found|not installed|permission denied', reason, re.I)


def row_of(rows, name, tag):
    """The `hcom list` row of the agent hcom printed as name (listed as <tag>-<name>)."""
    return (rows or {}).get(f'{tag}-{name}') or (rows or {}).get(name)


def client_ran(row):
    return bool(row.get('session_id') or (row.get('launch_context') or {}).get('pid_identity'))


def outcome(name, tag):
    """('started' | 'failed' | 'unknown', reason) of the launch hcom just named."""
    end = time.monotonic() + CHECK
    while True:
        rows = watch.listing()
        row = row_of(rows, name, tag)
        if row and row.get('status_context') == 'launch_failed':
            return 'failed', ' / '.join(str(row.get('status_detail') or 'launch failed').split('\n'))
        if row and client_ran(row):
            return 'started', None
        if rows is not None and (not row or row.get('status') != 'launching'):
            return 'unknown', None
        if time.monotonic() >= end:
            return 'unknown', None
        time.sleep(POLL)


def attempt(command, tag, on_started, env=None):
    """Run the launch command, passing its output on; (exit code, state, reason, name, batch id).
    on_started is called as soon as the client runs, while hcom may still wait for it."""
    state, reason, name, batch, said = 'unknown', None, None, None, ''
    with tempfile.TemporaryFile('w+') as errors:
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors, text=True,
                              env=env) as process:
            for line in process.stdout:
                print(line, end='', flush=True)
                said += line
                if found := re.match(r'Names:\s*(\S+)\s*$', line):
                    name = found[1]
                elif name and not batch and (found := re.match(r'Batch id:\s*(\S+)', line)):
                    batch = found[1]
                    state, reason = outcome(name, tag)
                    if state == 'started':
                        on_started()
        errors.seek(0)
        complaint = errors.read()
    sys.stderr.write(complaint)
    code = process.returncode
    if state == 'unknown' and code not in (0, 2):  # 2: still starting, or waiting for the user
        found = re.search(r'^Launch failed:\s*(.+)', said, re.M)
        state, reason = 'failed', found[1] if found else complaint.strip() or said.strip()
    return code, state, reason, name, batch


def clean(name, tag, tool, batch):
    """Close the pane and drop the entry a failed launch left; why something is left, or None."""
    left = None
    for tried in range(CLEAN_TRIES):
        if tried:
            time.sleep(CLEAN_POLL)
        rows = watch.listing()
        if rows is None:
            left = 'hcom list could not be read'
            continue
        row = row_of(rows, name, tag)
        if row and row.get('status_context') != 'launch_failed' and client_ran(row):
            return f"{row['name']} is running after all"
        full = row['name'] if row else f'{tag}-{name}'
        context = (row or {}).get('launch_context') or {}
        if context.get('terminal_preset_effective') in (None, 'herdr'):
            pane = context.get('pane_id') or watch.launch_pane(name, tool, {'data': {'batch_id': batch}})
            if pane:
                # Only the idle shell this launch left: never a pane someone uses.
                result, why = watch.guarded_close(
                    pane, lambda pid: watch.idle_leftover(pid, name, tool), full)
                if result not in ('closed', 'gone'):
                    left = f'Herdr pane {pane} is still open' + (f': {why}' if why else '')
                    continue
        if not row:
            return None
        # `hcom kill` refuses an agent without a process. No --name: hcom launches for a caller
        # it does not list, but would not stop for one.
        watch.hcom('stop', full)
        after = watch.listing()
        if after is not None and full not in after:
            return None
        left = f'{full} is still in hcom list'
    return left


def started_pane(name, tag, tool, batch, *, session=None):
    end = time.monotonic() + CHECK
    while True:
        rows = watch.listing()
        row = row_of(rows, name, tag)
        if row and session and row.get('session_id') not in (None, '', session):
            return None, None
        pane = ((row or {}).get('launch_context') or {}).get('pane_id') or (
            batch and watch.launch_pane(name, tool, {'data': {'batch_id': batch}}))
        if pane or time.monotonic() >= end:
            return pane, row
        time.sleep(POLL)


def landed(name, tag, tool, batch, space):
    """False, with a line saying why, when the started agent's pane is not in the workspace."""
    wanted = space['workspace_id']
    pane, row = started_pane(name, tag, tool, batch)
    found = pane and workspace.pane_workspace(pane)
    if found == wanted:
        return True
    where = f'is in workspace {found}, not {wanted}' if found else (
        f'has no pane that could be found in workspace {wanted}' if row and not pane else None)
    if not where:
        say(f'could not confirm that {name} opened in workspace {wanted}')
        return True
    say(f'{name} {where}. It is running, so do not launch it again: check it with '
        f'`hcom list {name} -v`.')
    return False


def resume(command, snapshot):
    """Run `hcom r <target> ...` and restore the former Herdr place when known."""
    tag, tool = snapshot.get('tag'), snapshot.get('tool')
    old_name = snapshot.get('name') or command[2]
    former, former_label, label = workspace.former_place(snapshot.get('session_id'), tool,
                                                        old_name, tag)
    command, env, space, _ = workspace.resume_place(command, snapshot.get('directory'),
                                                    former, former_label, name=old_name)
    if env is None:
        code = subprocess.call(command)
        if not code:
            workspace.restore_tab(label, None, None)
        return code
    code, state, _, name, batch = attempt(command, tag, lambda: None, env)
    if code or state == 'failed':
        return code or 1
    pane = None
    if name and (space or label):
        pane, _ = started_pane(name, tag, tool, batch, session=snapshot.get('session_id'))
    if space:
        wanted = space['workspace_id']
        actual = pane and workspace.pane_workspace(pane)
        if actual != wanted:
            outcome = f'opened in {actual}' if actual else 'the new pane could not be verified'
            say(f'could not restore workspace {wanted} ({outcome})')
    workspace.restore_tab(label, pane, env)
    return 0


def launch(command, *, tool, tag, event_id, start_watch):
    """Launch, retrying a momentary failure; the exit code. start_watch(event id) starts the
    background check of the launch that stands: one that is retried is never reported by it.
    The agent opens in the Herdr workspace of the project of --dir, or of the current folder."""
    command, env, space = workspace.place(command)
    for retries, wait in enumerate((*WAITS, None)):
        after, watched = event_id(), []

        def check():
            if not watched:
                watched.append(True)
                try:
                    start_watch(after)
                except OSError as error:  # the launch itself is fine; only its check is lost
                    say(f'background check not started: {error}')

        code, state, reason, name, batch = attempt(command, tag, check, env)
        if state != 'failed' or not transient(reason):
            check()
            if state == 'failed' and not code:
                say(f'launch failed: {reason}')
            if (space and name and state != 'failed' and not code
                    and not landed(name, tag, tool, batch, space)):
                return 1
            return code or (1 if state == 'failed' else 0)
        left = clean(name, tag, tool, batch) if name else None
        if left:
            say(f'launch failed: {reason}. Not retried, because the failed launch could not be '
                f'cleaned up: {left}')
            return 1
        if wait is None:
            say(f'launch failed after {retries} retries: {reason}')
            return 1
        say(f'launch failed for a moment: {reason}. Cleaned up; retry {retries + 1} of '
            f'{len(WAITS)} in {wait} s.')
        time.sleep(wait)
