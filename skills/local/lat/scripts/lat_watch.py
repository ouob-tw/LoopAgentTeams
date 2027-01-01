"""Observe a LAT 2 round and wake stalled agents."""
import argparse
import contextlib
from datetime import datetime
import fcntl
from functools import cache
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import time

from _journal import locked
import lat_ledger
import lat_scope
from lat_session import _bindings, session_path, write

HERE = Path(__file__).parents[1]
# The interpreter behind a virtual environment, found while that still exists: a watcher outlives the
# worktree whose .venv started it. These scripts need the standard library only.
PYTHON = os.path.realpath(sys.executable)
# Failed rounds in a row before the watcher restarts itself, and again before it tells the
# controller: about 8 minutes in all, and a passing fault of a few minutes does nothing.
FAILED_ROUNDS = 4
# Age of the last good round after which `watch wait` and `watch alarm` replace the watcher: five
# polls, past one slow round and short of the ten minutes an alarm may be late.
STALE_AFTER = 300


def read(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def name(value):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', value or ''):
        raise ValueError(f'Invalid agent or session name {value!r}')
    return value


def command(*args, timeout=30):
    try:
        return subprocess.run(list(args), text=True, capture_output=True, timeout=timeout, check=True).stdout
    except subprocess.SubprocessError as error:
        raise ValueError(f'{args[0]} {args[1]} failed') from error


def roster(*, timeout=30):
    # Not asked under anyone's name: HCOM refuses one it no longer lists.
    return entries(command('hcom', 'list', '--json', timeout=timeout))


def entries(text):
    agents = json.loads(text)
    if not isinstance(agents, list):
        raise ValueError('Invalid HCOM list')
    return {name(a['name']): agy_entry(a) if a.get('tool') == 'antigravity' else a for a in agents}


def agy_entry(agent):
    """hcom's entry for agy under LAT's name for it, as session records and wait files have it. One that
    answered its first prompt before hcom saw it ready stays `launch_blocked` until its next turn (#968)."""
    sid = agent.get('session_id')
    if not sid:
        match = re.search(r'(?:^|/)brain/([A-Za-z0-9][A-Za-z0-9_-]{0,127})/',
                          agent.get('transcript_path') or '')
        sid = match.group(1) if match else None
    idle = agent.get('status_context') == 'launch_blocked' and sid
    return dict(agent, tool='agy', session_id=sid, **(dict(status='listening') if idle else {}))


def locate(agents, client, sid, known=None):
    """The key of the agent that runs this conversation now, or None. A name is only its current address:
    a resume can give it another one, and hcom may then give the old name to someone else. Entries that
    stopped count only when none runs. `known` settles which one when several are left."""
    found = [k for k, a in agents.items() if (a.get('tool'), a.get('session_id')) == (client, sid)]
    found = [k for k in found if agents[k].get('status') != 'inactive'] or found
    if len(found) > 1:
        found = [k for k in found if known in aliases(agents, k)]
    return found[0] if len(found) == 1 else None


def address(client, sid, known, agents=None):
    """The HCOM name to reach a controller under; `known` is the one it was recorded with."""
    agents = roster() if agents is None else agents
    key = locate(agents, client, sid, known)
    if not key:
        raise ValueError(f'No active agent for @{known}: HCOM does not list its {client} session')
    return key


def reachable(client, sid, known, agents=None):
    """`address`, for a message to someone else: refuse a session that stopped, whose next name is unknown."""
    agents = roster() if agents is None else agents
    key = address(client, sid, known, agents)
    if agents[key].get('status') == 'inactive':
        raise ValueError(f'No active agent for @{known}: its {client} session has stopped')
    return key


def bind_owner(agents, record):
    """Put the controller under its recorded name, which its state files and ledger rows use, whatever
    its name is now. Return the other agents that answer to that name; they never stand in for it."""
    owner = record['agent']
    key = locate(agents, record['client'], record['session_id'], owner)
    others = [a for k, a in agents.items() if k != key and owner in aliases(agents, k)]
    info = agents.pop(key, None)
    agents.pop(owner, None)
    if info:
        taken = any(a.get('status') != 'inactive' for a in others)
        agents[owner] = dict(info, former_name=owner) if taken else info
    return others


def aliases(agents, key):
    info = agents.get(key, {})
    return {key, info.get('name'), info.get('base_name')} - {None, info.get('former_name')}


def caller(agents, owner):
    """The name hcom knows the controller by now."""
    return agents.get(owner, {}).get('name') or owner


def resolve(agents, target):
    if name(target) in agents:
        return target
    matches = [k for k in agents if target in aliases(agents, k)]
    if len(matches) > 1:
        raise ValueError(f'Ambiguous agent {target}')
    return matches[0] if matches else target


def sessions(workspace):
    for path in session_path('codex', 'sid').parent.glob('*.json'):
        record = read(path)
        if (record.get('version') == 2 and record.get('status') == 'active'
                and record.get('workspace') == str(workspace)):
            yield record


def workers(record, agents):
    result = {}
    for row in lat_ledger.read(Path(record['ledger']))['items']:
        if row['status'] not in ('assigned', 'unassigned', 'in_progress'):
            continue
        target = row['agent']
        if not target and row.get('tag'):
            tagged = [k for k, a in agents.items() if a.get('tag') == row['tag']]
            if len(tagged) == 1:
                target = tagged[0]
        if target:
            result.setdefault(resolve(agents, target), []).append(row)
    return result


def wait_path(root, info):
    return root / 'waits' / f"{name(info['tool'])}-{name(info['session_id'])}.json"


def process_start(pid, *, running=False):
    try:
        fields = Path(f'/proc/{int(pid)}/stat').read_text().rsplit(')', 1)[1].split()
        return None if running and fields[0] in ('Z', 'X') else int(fields[19])
    except (OSError, IndexError, ValueError):
        return None


@cache
def classifier():
    base = Path(__file__).resolve().parents[2]
    path = base / 'hcom-spawn/scripts/screen.py'
    spec = importlib.util.spec_from_file_location('lat_spawn_screen', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def terminal(me, info):
    screen = classifier()
    client = info['tool']
    transcript = info.get('transcript_path')
    login, notice = screen.claude_transcript_evidence(transcript) if client == 'claude' else (None, None)
    try:
        term = json.loads(command('hcom', 'term', info['name'], '--json', '--name', me))
    except (OSError, ValueError):
        term = {}
    if client == 'agy':
        term = agy_prompt(term, info)
    issue = screen.classify({**term, **info, 'client': client, 'claude_login': login,
                             'claude_notice': notice})
    return term, issue


def agy_prompt(term, info):
    """hcom takes the hint agy shows in its empty input box for typed text, so it never calls agy
    ready nor wakes it for a message (#968). The cursor stays at the start of the box under a hint
    and moves behind typed text."""
    lines, cursor = term.get('lines'), term.get('cursor')
    if agy_quota_panel(lines):
        return dict(term, ready=False, prompt_empty=False)
    if info['status'] != 'listening' or not isinstance(lines, list) or not isinstance(cursor, list):
        return term
    row, column = (cursor + [None, None])[:2]
    if column != 2 or type(row) is not int or not 0 <= row < len(lines) or not str(lines[row]).startswith('>'):
        return term
    return dict(term, ready=True, prompt_empty=True, input_text='')


def agy_quota_panel(lines):
    if not isinstance(lines, list):
        return False
    rows = [line.strip() for line in lines if isinstance(line, str) and line.strip()]
    for index in range(len(rows) - 1, -1, -1):
        if re.match(r'Quota limit reached\b', rows[index], re.I):
            header = ' '.join(rows[max(0, index - 2):index])
            tail = rows[index + 1:]
            return (not any(re.fullmatch(r'─{8,}', row) for row in tail)
                    and (bool(re.search(r'Antigravity CLI\s+quota limit reached$', header, re.I))
                         or (index == 0 and 'Not now' in tail and any(row.startswith('Keyboard:') for row in tail))))
    return False


def ready(term):
    return (term.get('ready') is True and term.get('prompt_empty') is True
            and not term.get('input_text') and not classifier().working(term))


def notify(agents, owner, agent, message, user=False):
    user = user or owner == agent
    owner = caller(agents, owner)
    command('hcom', 'send', '@' + owner, '--intent', 'inform' if user else 'request',
            '--from', 'lat-watch', '--name', owner, '--', f'LAT watch {agent}: {message}')
    if user:
        try:
            command('herdr', 'notification', 'show', f'LAT {agent} 需要處理', '--sound', 'request')
        except (OSError, ValueError):
            pass  # The conversation still has the notice on hosts without Herdr.


def paused_folder():
    base = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    override = Path(os.environ.get('LAT_HCOM_PAUSED_DIR', ''))
    return override if override.is_absolute() else base / 'lat/hcom-paused'


@contextlib.contextmanager
def agy_terminal_claim(info):
    """Share the board's agy-input message-terminal reservation and retain evidence of input."""
    folder = paused_folder() / 'agy-input'
    lock = folder / 'lock'
    pid = os.getpid()
    ticks = process_start(pid)
    sid = name(info['session_id'])
    claim = None
    try:
        lock.mkdir()
    except FileExistsError:
        try:
            if time.time() - lock.stat().st_mtime > 5:
                lock.rmdir()  # Board's directory lock uses the same stale interval.
        except OSError:
            pass
        yield False
        return
    except OSError:
        yield True
        return
    try:
        for path in folder.glob(f'{sid}-*-message-terminal'):
            if not re.fullmatch(r'\d+-\d+-message-terminal', path.name[len(sid) + 1:]):
                continue
            entry = read(path)
            owner = entry.get('owner') or {}
            started = owner.get('ticks')
            if started and process_start(owner.get('pid'), running=True) == started:
                settled = entry.get('settledAt')
                if settled is None or settled > time.time() * 1000 - 15_000:
                    break
        else:
            identity = dict(pid=pid, ticks=ticks)
            path = folder / f'{sid}-{pid}-{ticks}-message-terminal'
            write(path, dict(id=f'{pid}-{time.time_ns()}', owner=identity, run=identity, stage='reserved', unknownAt=None))
            claim = path
    except (OSError, ValueError, TypeError, AttributeError):
        yield_without_claim = True
    else:
        yield_without_claim = False
    finally:
        lock.rmdir()
    if claim is None:
        yield yield_without_claim
        return

    # Mark the attempt before the external write. Keep the receipt even if hcom times out.
    def sending():
        entry = read(claim)
        write(claim, dict(entry, stage='sending', unknownAt=int(time.time() * 1000)))

    try:
        yield sending
    finally:
        entry = read(claim)
        if entry.get('stage') == 'sending':
            write(claim, dict(entry, settledAt=int(time.time() * 1000)))
        else:
            claim.unlink(missing_ok=True)


def inject(root, me, agent, info, now, kind, text):
    reservation = agy_terminal_claim(info) if info['tool'] == 'agy' else contextlib.nullcontext(True)
    with reservation as claim:
        # Recheck after event/ledger queries and locks. Never submit a newly typed draft.
        term, issue = terminal(me, info)
        expected = 'model-capacity' if kind == 'capacity-continue' else None
        if not claim or (info['tool'] == 'agy' and agy_quota_panel(term.get('lines'))):
            return False
        if not ready(term) or (issue.kind if issue else None) != expected:
            raise ValueError('Terminal changed before delivery. Retry next cycle.')
        if callable(claim):
            claim()
        command('hcom', 'term', 'inject', info['name'], text, '--enter', '--name', me)
    path = root / agent / 'nudges.jsonl'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        print(json.dumps(dict(at=now, nudges=[kind])), file=stream)
    return True


def events(me, *filters, timeout=30):
    output = command('hcom', 'events', *filters, '--full', '--name', me, timeout=timeout)
    return [json.loads(line) for line in output.splitlines() if line.strip()]


def progress(me, info):
    sid = name(info['session_id'])
    query = f"json_extract(data, '$.session') = '{sid}' AND COALESCE(json_extract(data, '$.context'),'') NOT LIKE 'deliver:%'"
    recent = events(me, '--sql', query, '--last', '1')
    last = max((e['id'] for e in recent if e.get('data', e).get('session') == sid), default=0)
    try:
        stat = Path(info.get('transcript_path') or '').stat() if info.get('transcript_path') else None
    except OSError:
        stat = None
    return [last, stat.st_size if stat else 0, stat.st_mtime_ns if stat else 0]


def turn(info, offset=None):
    """Codex turn boundary and whether new transcript entries are only a nudge echo."""
    path = info.get('transcript_path')
    if not path:
        return None, False
    finished = None
    echo = False
    try:
        with Path(path).open('rb') as stream:
            start = max(0, stream.seek(0, os.SEEK_END) - 256 * 1024)
            stream.seek(start)
            if start:
                stream.readline()
            while line := stream.readline():
                record = json.loads(line)
                payload = record.get('message') or record.get('payload') or {}
                kind = payload.get('type')
                if info['tool'] == 'codex' and record.get('type') == 'event_msg':
                    if kind == 'task_complete':
                        finished = True
                    elif kind in ('task_started', 'user_message'):
                        finished = False
                if offset is None or stream.tell() <= offset:
                    continue
                if kind == 'task_started' and echo:
                    echo = False
                content = payload.get('content', payload.get('message', ''))
                if isinstance(content, list):
                    if any(i.get('type') in ('tool_use', 'tool_result') for i in content):
                        return finished, False
                    content = ''.join(i.get('text', '') for i in content)
                if kind == 'user_message' or payload.get('role') == 'user':
                    if not content.startswith('[lat-watch]'):
                        return finished, False
                    echo = True
                elif kind in ('function_call', 'custom_tool_call', 'exec_command_begin') or len(content) > 200:
                    return finished, False
    except (OSError, ValueError, AttributeError, TypeError, RecursionError):
        return None, False
    return finished, echo


def stalled(root, owner, agent, agents, state, status, empty, now, term=None, unread=0):
    age = now - state['since']
    term = term or {}
    if 'nudged' in state:
        if now - state['nudged'] >= 600 and 'reported' not in state:
            notify(agents, owner, agent, 'No progress ten minutes after nudge')
            state['reported'] = now
        elif agent != owner and now - state.get('reported', now) >= 600 and not state.get('user'):
            notify(agents, owner, agent, 'Still stalled after escalation', True)
            state['user'] = True
    elif status == 'blocked' or status == 'active' and not empty:
        if age >= (600 if status == 'blocked' else 1200) and 'reported' not in state:
            notify(agents, owner, agent, 'Waiting for approval' if status == 'blocked' else 'Command still running')
            state['reported'] = now
    elif (agents[agent]['tool'] in ('claude', 'codex', 'agy') and term.get('lines')
          and term.get('prompt_empty') is not True and not term.get('input_text')
          and not classifier().working(term)):
        # The composer is covered or gone: a menu or notice no rule recognizes. Nothing can be typed
        # for the agent, so the controller sees what it shows. An empty composer that only reads as
        # not ready (a Claude prompt with a background shell), a client whose composer hcom does not
        # parse and a screen that could not be read are left alone.
        if age >= 600 and 'reported' not in state:
            shown = [line.strip() for line in term.get('lines') or [] if isinstance(line, str) and line.strip()]
            notify(agents, owner, agent, 'Not ready on an unrecognized screen: ' + ' | '.join(shown[-6:])[-400:])
            state['reported'] = now
    elif empty and age >= (600 if status == 'listening' or unread else 1200):
        if not inject(root, caller(agents, owner), agent, agents[agent], now, 'nudge', '[lat-watch] Read unread HCOM messages and finish unblocked work.'):
            return
        state['nudged'] = now


def waits_on_others(root, state):
    """True while the agent holds a wait on an agent or a decision. An alarm is its own work."""
    wait = read(root / 'waits' / state['wait_file']) if state.get('wait_file') else {}
    return (wait.get('active') is True and wait.get('ledger') == state.get('ledger')
            and wait.get('kind') in ('agent', 'decision'))


def asked(root, sid, now):
    """True while the user still owes this controller an answer. A question untouched for longer
    than the longest wait (12 hours) is taken as forgotten and no longer counts."""
    return any(v.get('session') == sid and v.get('status') == 'pending' and now - v['changed'] < 43200
               for v in decisions(root).values())


def ledger_due(agents, owner, agent, rows, saved, now, waiting=False):
    """Escalate deadlines even when the terminal is busy or unavailable, except for a row
    whose agent waits on someone else: that delay is not the agent's."""
    sent = saved.setdefault('sent', {})
    pending = []
    for row in rows:
        index = row['id']
        for field, delay in [('assigned_at', 600), ('estimate', 0), ('deadline', 0)]:
            value = row.get(field)
            if not value or field == 'assigned_at' and row['status'] == 'in_progress':
                continue
            due = datetime.fromisoformat(value).timestamp() + delay
            if now < due:
                continue
            key = f'{index}:{field}:{value}'
            if field == 'deadline' and waiting:
                continue
            if field == 'deadline':
                text = f"Row {index} ({row['status']}) deadline passed {int(now - due)}s ago"
                if key not in sent:
                    notify(agents, owner, agent, text)
                    sent[key] = now
                elif now - sent[key] >= 600 and key + ':user' not in sent and agent != owner:
                    notify(agents, owner, agent, text, True)
                    sent[key + ':user'] = now
            elif key not in sent:
                action = f'ledger start {index}' if field == 'assigned_at' else 'estimate passed. Report progress or finish'
                pending.append((key, f'[lat-watch] Row {index}: {action}'))
    return pending


def capacity(root, me, info, state, now, term):
    agent = info['name']
    base = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'hcom-spawn/capacity'
    base.mkdir(parents=True, exist_ok=True)
    fd = os.open(base, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        claim = read(base / f'{agent}.json')
        if claim.get('start') and process_start(claim['pid']) == claim['start']:
            return True
        if 'continued' not in state and ready(term) and info['status'] != 'inactive':
            if not inject(root, me, agent, info, now, 'capacity-continue', 'Continue'):
                return True
            state['continued'] = now
            write(base / f'{agent}.continued.json', dict(at=now, transcript=info.get('transcript_path'),
                                                         size=state['marker'][1]))
        return now - state.get('continued', 0) < 300
    finally:
        os.close(fd)


def observe(root, owner, agent, agents, state, now, ledger, rows, quiet=False):
    info, me = agents.get(agent), caller(agents, owner)
    pending = ledger_due(agents, owner, agent, rows, state, now, waits_on_others(root, state))
    if info:
        term, issue = terminal(me, info)
    else:
        term, issue = {}, None
    if not info or info['status'] == 'inactive' and not issue:
        state['missing'] = state.get('missing', 0) + 1
        if agent != owner and state['missing'] >= 2 and not state.get('missing_notice'):
            notify(agents, owner, agent, 'Missing or inactive in HCOM')
            state['missing_notice'] = True
        if state.get('wait_file'):
            check_wait(root, owner, agent, agents, state, now, False)
        return
    if state.get('wait_file') != wait_path(root, info).name or state.get('missing'):
        sent = state.pop('sent')
        state.clear()
        state.update(session=info['session_id'], wait_file=wait_path(root, info).name, ledger=ledger, sent=sent)
    status = info['status']
    finished, echo = turn(info, state.get('echo_offset'))
    empty = ready(term) and finished is not False
    marker = progress(me, info) + [status, empty]
    if marker != state.get('marker') and not echo:
        state.pop('echo_offset', None)
        state.update(marker=marker, stall=dict(since=now))
    stall = state['stall']
    usable = empty and (status == 'listening' or status == 'active' and finished is True)
    if agent == owner and usable and not info.get('unread_count') and asked(root, info['session_id'], now):
        state['stall'] = stall = dict(since=now)  # DECIDE ended the turn: the user's answer comes next.
    state.update(status=status, busy=not empty and status == 'active')
    if info['tool'] == 'agy' and agy_quota_panel(term.get('lines')):
        check_wait(root, owner, agent, agents, state, now, False)
        return
    if issue:
        check_wait(root, owner, agent, agents, state, now, False)
        if issue.kind == 'crash' and now - stall['since'] < 1200:
            return
        if issue.kind == 'model-capacity' and capacity(root, me, info, state, now, term):
            return
        signature = [issue.kind, issue.reset_time]
        repeat = agent != owner and issue.kind != 'login' and now - state.get('notified', now) >= 1200
        if state.get('error') != signature or repeat:
            detail = 'Continue was sent five minutes ago' if issue.kind == 'model-capacity' and 'continued' in state else issue.line
            notify(agents, owner, agent, f'{issue.kind} {detail}')
            state.update(error=signature, notified=now)
        return
    if state.pop('error', None) or 'continued' in state:
        state.pop('continued', None)
        state['stall'] = stall = dict(since=now)
    if info['tool'] == 'agy' and usable and info.get('unread_count') and now - state.get('woken', 0) >= 300:
        # hcom's own wake does not reach an idle agy; its prompt hook then delivers the messages.
        if inject(root, me, agent, info, now, 'wake', '<hcom>'):
            state['woken'] = now
        return
    if check_wait(root, owner, agent, agents, state, now, usable):
        return
    if pending and usable:
        key, text = pending[0]
        if inject(root, me, agent, info, now, 'ledger-reminder', text):
            state['sent'][key] = now
            stall['nudged'] = now
    elif status in ('listening', 'active', 'blocked') and not quiet:
        stalled(root, owner, agent, agents, stall, status, empty, now, term, info.get('unread_count') or 0)


@cache
def panel():
    return _bindings()


def follow_binding(record, agents, state):
    """Keep the board binding on the controller's pane, which mass-resume.py reads after a stop.

    Return whether HCOM lists the session as running. A resume can give the controller another name,
    so only the session counts here.
    """
    key = locate(agents, record['client'], record['session_id'], record['agent'])
    if not key or agents[key].get('status') == 'inactive':
        return False
    try:
        panel().follow_pane(record['session_id'])
        state.pop('binding_failure', None)
    except (ImportError, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        state['binding_failure'] = str(error) or repr(error)
    return True


def paused(record):
    base = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state'))
    folder = Path(os.environ.get('LAT_HCOM_PAUSED_DIR', base / 'lat/hcom-paused'))
    result = set()
    for path in folder.glob('*.json'):
        try:
            pause = read(path)
            if pause.get('session_id') == path.stem and pause.get('paused_at'):
                # The controller goes by its session: another agent may hold its name by now.
                own = (pause['session_id'] == record['session_id']
                       and pause.get('client') in (None, record['client']))
                if own or pause['hcom_name'] != record['agent']:
                    result.add(record['agent'] if own else pause['hcom_name'])
        except (OSError, ValueError, KeyError):
            continue
    return result


def fingerprint():
    """The installed code the watcher runs, or None while it cannot be read."""
    paths = [*HERE.glob('scripts/*.py'), *HERE.glob('herdr-panel/*.py'),
             HERE.parent / 'hcom-spawn/scripts/screen.py']
    digest = hashlib.sha256()
    try:
        for path in sorted(paths):
            digest.update(f'{path}\0'.encode() + path.read_bytes() + b'\0')
    except OSError:
        return None
    return digest.hexdigest()


def run_args(record):
    return [PYTHON, str(HERE / 'scripts/lat.py'), 'watch', 'run',
            '--workspace', record['workspace'], '--orchestrator', record['agent']]


def probe(record):
    """Why the installed code cannot start this watcher, or None."""
    try:
        result = subprocess.run([*run_args(record), '--probe'], stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as error:
        return str(error)
    if result.returncode:
        return (result.stderr.strip().splitlines() or [f'exit status {result.returncode}'])[-1]


def reexec():
    """Become the installed code, with the same process, session and arguments. The run lock is
    released by the exec; a watcher that takes it first does the same job."""
    os.execv(PYTHON, [PYTHON, str(HERE / 'scripts/lat.py'), *sys.argv[1:]])


def alert(record, message):
    """Tell the controller, under its recorded name when HCOM cannot even be listed."""
    owner = record['agent']
    try:
        agents = roster()
    except (ValueError, OSError):
        current = owner
    else:
        current = address(record['client'], record['session_id'], owner, agents)
    notify({owner: dict(name=current)}, owner, owner, message)


def repair(record, state, path):
    """After FAILED_ROUNDS rounds in a row failed: restart once, then tell the controller once."""
    if state.get('failures', 0) < FAILED_ROUNDS or state.get('alerted'):
        return
    broken = None
    if not state.get('restarted') and not (broken := probe(record)):
        state.update(restarted=True, failures=0)
        write(path, state)
        reexec()
        return
    cli = shlex.join(['uv', 'run', '--no-project', 'python', str(HERE / 'scripts/lat.py'), 'watch', 'restart',
                      '--workspace', record['workspace'], '--orchestrator', record['agent']])
    why = f'the installed code cannot start ({broken})' if broken else 'it still fails after restarting itself'
    try:
        alert(record, f"the watcher checks nothing, so waits and alarms will not ring: {why}. "
                      f"Error: {state['failure']}. Fix that cause or reinstall the LAT skill (the watcher "
                      f"switches to a new install by itself), then check it with: {cli}")
    except (ValueError, OSError) as error:
        print(f'LAT watch notice failed: {error}', file=sys.stderr)
        return
    state['alerted'] = True
    write(path, state)


def fresh(state, since=0):
    """True when a live watcher finished a good round lately, and not before `since`."""
    checked = state.get('checked', 0)
    return bool(state.get('running') and checked >= since and time.time() - checked < STALE_AFTER
                and state.get('start') and process_start(state['pid']) == state['start'])


def proc(pid, entry):
    return Path(f'/proc/{pid}/{entry}').read_bytes().decode(errors='surrogateescape').split('\0')


def watches(pid, record):
    """True when this process is `watch run` for this workspace and controller."""
    try:
        argv = proc(pid, 'cmdline')
        start = argv.index('watch')
        workspace = Path(f'/proc/{pid}/cwd') / argv[argv.index('--workspace', start) + 1]
        return (argv[start + 1] == 'run' and argv[argv.index('--orchestrator', start) + 1] == record['agent']
                and workspace.resolve() == Path(record['workspace']))
    except (OSError, ValueError, IndexError):
        return False


def running_watcher(lock, record):
    """The PID of this controller's watcher that holds the run lock, or None."""
    try:
        inode = str(lock.stat().st_ino)
    except FileNotFoundError:
        return None
    for line in Path('/proc/locks').read_text().splitlines():
        fields = line.split()
        if (len(fields) > 5 and fields[1] == 'FLOCK' and fields[5].rsplit(':', 1)[-1] == inode
                and watches(int(fields[4]), record)):
            return int(fields[4])


def held(lock):
    with lock.open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def age(pid):
    ticks = process_start(pid)
    if ticks is None:
        return 0
    return float(Path('/proc/uptime').read_text().split()[0]) - ticks / os.sysconf('SC_CLK_TCK')


def await_round(path, since, seconds):
    """Wait for a good round at or after `since`. Return why there was none, or None."""
    end = time.monotonic() + seconds
    while True:
        state = read(path)
        if fresh(state, since):
            return None
        if state.get('failure') and state.get('attempted', 0) >= since > 0:
            return state['failure']
        if time.monotonic() >= end:
            return state.get('failure') or f'no good round within {seconds} seconds'
        time.sleep(0.2)


def restore(record, root, *, own=True, force=False):
    """Make sure this controller has a watcher that works; replace one whose last good round is old
    (every one with `force`). `own` says the caller is the controller, whose environment a new watcher
    may take. Raise with the reason when that fails."""
    folder = root / name(record['agent'])
    path, lock = folder / 'state.json', folder / 'run.lock'
    if not force and fresh(read(path)):
        return
    folder.mkdir(parents=True, exist_ok=True)
    with locked(folder / 'restore.json'):
        if not force and fresh(read(path)):
            return
        pid = running_watcher(lock, record)
        start = pid and process_start(pid)
        if not pid and held(lock):
            raise ValueError(f'Cannot restore the watcher: an unrecognized process holds {lock}')
        # A watcher that just started has not finished its first round yet.
        if pid and not force and age(pid) < 90 and not read(path).get('failure'):
            if not await_round(path, 0, 60):
                return
        if broken := probe(record):
            raise ValueError(f'Cannot restore the watcher: the installed code cannot start ({broken})')
        # The replaced watcher's environment is the controller's own.
        env = None if own else {k: v for k, v in os.environ.items()
                                if k not in ('HCOM_INSTANCE_NAME', 'HCOM_PROCESS_ID', 'HCOM_TAG')}
        if pid:
            try:
                theirs = dict(item.split('=', 1) for item in proc(pid, 'environ') if '=' in item)
            except OSError:
                theirs = None
            # The waits above are long enough for it to end and its PID to be reused: look again.
            if running_watcher(lock, record) != pid or process_start(pid) != start:
                pid = None
            else:
                env = env if theirs is None else theirs
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGTERM)
        if pid:
            end = time.monotonic() + 10
            while running_watcher(lock, record) == pid:
                if time.monotonic() >= end:
                    raise ValueError(f'Cannot restore the watcher: PID {pid} did not stop')
                time.sleep(0.1)
        since = time.time()
        ensure_running(record, env)
        if reason := await_round(path, since, 60):
            raise ValueError(f'Cannot restore the watcher: {reason}')


def monitor(args):
    root = args.workspace.resolve() / '.lat/v2/watch'
    owner = name(args.orchestrator)
    path = root / owner / 'state.json'
    if args.action == 'restart':
        record = next((r for r in sessions(args.workspace.resolve()) if r['agent'] == owner), None)
        if not record:
            raise ValueError('No active controller in this workspace')
        restore(record, root, force=True)
        print(f'Watcher running with the installed code, PID {read(path)["pid"]}')
        return
    if getattr(args, 'probe', False):
        # Load what a round loads lazily, and read what a start reads. No lock, nothing written.
        import lat_stop_card
        classifier()
        read(path)
        list(sessions(args.workspace.resolve()))
        return
    if args.action == 'status':
        state = read(path)
        state['running'] = bool(state.get('running') and state.get('start') and
                                process_start(state['pid']) == state['start'])
        state['waits'] = [w for p in (root / 'waits').glob('*.json')
                          if (w := read(p)).get('agent') in state.get('agents', {}) and w.get('active')
                          and w.get('ledger') == state.get('ledger')]
        print(json.dumps(state))
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with (path.parent / 'run.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        state = read(path)
        records = [r for r in sessions(args.workspace.resolve()) if r['agent'] == owner]
        # Two active controllers can have the same name: go on with the one this state is of.
        record = next((r for r in records if r['ledger'] == state.get('ledger')), records[0] if records else None)
        if not record:
            raise ValueError('No active controller in this workspace')
        if state.get('ledger') != record['ledger']:
            state = dict(ledger=record['ledger'], agents={})
        session = session_path(record['client'], record['session_id'])
        loaded = seen = fingerprint()
        rejected = None
        while True:
            active = read(session)
            if (active.get('status') != 'active' or active.get('workspace') != record['workspace']
                    or active.get('agent') != owner):
                state['running'] = False
                write(path, state)
                lat_scope.reconcile(record)
                return
            if active['ledger'] != record['ledger']:
                # A new dispatch may have raced this process's last poll and lost the lock.
                record = active
                state = dict(ledger=record['ledger'], agents={})
            current = fingerprint()
            # Switch only once an install has stopped changing files, and only to code that starts.
            if current and current == seen and current not in (loaded, rejected):
                if broken := probe(record):
                    rejected = current
                    print(f'LAT watch keeps its code: {broken}', file=sys.stderr)
                else:
                    write(path, state)
                    reexec()
            seen = current
            now = state['attempted'] = time.time()
            try:
                from lat_stop_card import recover_cards
                recover_cards(Path(record['workspace']), record['session_id'])
                agents = roster()
                running = follow_binding(record, agents, state)
                others = bind_owner(agents, record)
                if others and owner not in agents:
                    if any(a.get('tool') == record['client'] == 'agy' and not a.get('session_id') for a in others):
                        raise ValueError('Controller agy session ID unavailable')
                    raise ValueError('Controller HCOM session mismatch')
                pauses = paused(record)
                if running or owner in agents or owner in pauses:
                    state.pop('gone', None)
                # agy reports no resume, so nothing would start another watcher before its first prompt.
                elif now - state.setdefault('gone', now) >= 3600 and record['client'] != 'agy':
                    state.update(running=False, reason='controller missing for one hour')
                    write(path, state)
                    return
                rows = workers(record, agents)
                rows.setdefault(owner, [])
                # Before the first dispatch the controller is usually talking with the user.
                talking = record['client'] != 'agy' and not lat_ledger.read(Path(record['ledger']))['items']
                state.update(running=True, pid=os.getpid(), start=process_start(os.getpid()),
                             agents={a: state['agents'].get(a, {}) for a in rows})
                checks = []  # why each agent's check failed; None for one that passed
                for agent, saved in state['agents'].items():
                    try:
                        if agent in pauses:
                            saved.pop('marker', None)
                            continue
                        observe(root, owner, agent, agents, saved, now, record['ledger'], rows[agent],
                                quiet=talking and agent == owner)
                        if saved.get('stall', {}).get('nudged') == now:
                            saved['echo_offset'] = saved['marker'][1]
                        saved.pop('failure', None)
                        checks.append(None)
                    except Exception as error:  # noqa: BLE001 - one agent never stops the others
                        saved['failure'] = str(error) or repr(error)
                        checks.append(saved['failure'])
                if checks and all(checks):
                    raise ValueError(f'Every agent check failed: {checks[0]}')
                state['checked'] = now
                for key in ('failure', 'failures', 'restarted', 'alerted'):
                    state.pop(key, None)
            except Exception as error:  # noqa: BLE001 - a half-installed module must not end the watch
                state['failure'] = str(error) or repr(error)
                state['failures'] = state.get('failures', 0) + 1
            write(path, state)
            lat_scope.reconcile(record)
            repair(record, state, path)
            if args.once:
                return
            time.sleep(60)


def ensure_running(record, env=None):
    """Dispatch calls this after activation. The child holds the singleton lock."""
    subprocess.Popen(run_args(record), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)


def register(groups):
    actions = groups.add_parser('watch', help=__doc__).add_subparsers(dest='action', required=True)
    for verb in ('run', 'status', 'restart'):
        parser = actions.add_parser(verb)
        parser.add_argument('--workspace', type=Path, required=True)
        parser.add_argument('--orchestrator', required=True)
        parser.set_defaults(func=monitor)
    actions.choices['run'].add_argument('--once', action='store_true')
    actions.choices['run'].add_argument('--probe', action='store_true', help=argparse.SUPPRESS)
    wait = actions.add_parser('wait')
    wait.add_argument('--for', dest='targets', action='append', default=[])
    for flag in ('for-pending', 'for-my-agents', 'json', 'drop-alarm'):
        wait.add_argument('--' + flag, action='store_true')
    minutes = dict(type=int, choices=range(1, 721), metavar='1..720')
    wait.add_argument('--minutes', **minutes)
    alarm = actions.add_parser('alarm')
    condition = alarm.add_mutually_exclusive_group(required=True)
    condition.add_argument('--after', **minutes)
    condition.add_argument('--pid', type=int)
    condition.add_argument('--file', type=Path)
    alarm.add_argument('--timeout', **minutes)
    for parser in (wait, alarm):
        parser.add_argument('--workspace', type=Path, required=True)
        parser.add_argument('--agent', required=True)
        parser.add_argument('--reason', required=True)
        parser.set_defaults(func=declare)


def decisions(root):
    result = {}
    ask = sys.modules.get('lat_ask')
    shared = ask.shared(root.parents[2]) if ask else root.parents[1]
    for path in (shared / 'decisions').glob('*.md'):
        header = path.read_text().split('\n## ', 1)[0]
        result[path.stem] = dict(re.findall(r'^- (status|session): (.+)$', header, re.M),
                                 changed=path.stat().st_mtime)
    return result


def declare(args):
    workspace = args.workspace.resolve(strict=True)
    root = workspace / '.lat/v2/watch'
    agents = roster()
    agent = resolve(agents, args.agent)
    if agent not in agents or not args.reason.strip():
        raise ValueError('Provide a listed agent and a nonempty reason')
    path = wait_path(root, agents[agent])
    records = list(sessions(workspace))
    record = next((r for r in records if (r['client'], r['session_id'])
                   == (agents[agent].get('tool'), agents[agent].get('session_id'))), None)
    if record:
        agent = record['agent']
    else:
        record = next((r for r in records if agent != r['agent'] and agent in workers(r, agents)), None)
    if not record:
        raise ValueError('No active controller monitors this agent')
    me = args.agent
    restore(record, root, own=agent == record['agent'])
    now = time.time()
    bind_owner(agents, record)
    wait = dict(agent=agent, active=True, declared_at=now, reason=args.reason.strip(), ledger=record['ledger'])
    if args.action == 'alarm':
        state = read(root / name(record['agent']) / 'state.json')
        if (not state.get('running') or state.get('ledger') != record['ledger']
                or process_start(state['pid']) != state.get('start')):
            raise ValueError('Restart the watcher before registering an alarm')
        if args.after and args.timeout:
            raise ValueError('--timeout is only for --file or --pid')
        if args.file and not args.file.is_absolute():
            raise ValueError('--file must be absolute')
        if args.pid is not None and args.pid <= 0:
            raise ValueError('--pid must be positive')
        wait['cursor'] = max((e['id'] for e in events(me, '--type', 'message', '--last', '1')), default=0)
        wait.update(kind='alarm', due_at=now + 60 * (args.after or args.timeout or 60))
        if args.file:
            wait['file'] = str(args.file)
        if args.pid:
            wait.update(pid=args.pid, start=process_start(args.pid))
    else:
        if (args.for_pending or args.for_my_agents) and agent != record['agent']:
            raise ValueError('Only controllers can expand pending decisions or open rows')
        pending = decisions(root)
        targets = [t.strip() for group in args.targets for t in group.split(',') if t.strip()]
        if args.for_my_agents:
            targets.extend(a for a in workers(record, agents) if a != agent)
        if args.for_pending:
            targets.extend(k for k, v in pending.items() if v.get('session') == record['session_id']
                           and v.get('status') == 'pending')
        entries = []
        for target in targets:
            if target in pending and target not in agents:
                if pending[target].get('status') != 'pending':
                    raise ValueError(f'{target} is no longer pending')
                entry = dict(target=target, kind='decision')
            else:
                target = resolve(agents, target)
                if target == agent:
                    raise ValueError('Cannot wait on yourself')
                entry = dict(target=target, kind='agent', session=agents.get(target, {}).get('session_id'))
            if entry not in entries:
                entries.append(entry)
        if not entries:
            raise ValueError('Nothing to wait for')
        if args.minutes and not any(e['kind'] == 'agent' and e['target'] != record['agent'] for e in entries):
            raise ValueError('--minutes requires a non-controller agent')
        cursor = max((e['id'] for e in events(me, '--type', 'message', '--last', '1')), default=0)
        wait.update(targets=entries, cursor=cursor, seconds=(args.minutes or 50) * 60)
        select_target(wait, record['agent'], now)
    with locked(path):
        previous = read(path)
        if previous.get('ledger') != record['ledger']:
            previous = {}
        if previous.get('active') and previous.get('kind') == 'alarm':
            if args.action == 'wait' and not args.drop_alarm:
                raise ValueError('Alarm has not rung yet. Use --drop-alarm to replace it.')
            print('Replacing alarm: ' + previous['reason'], file=sys.stderr)
        if wait.get('target') and previous.get('target') == wait['target']:
            wait['expiries'] = previous.get('expiries', 0)
        write(path, wait)
    if args.action == 'alarm' or args.json:
        print(json.dumps(wait, ensure_ascii=False))
    else:
        print('Waiting on ' + ', '.join(e['target'] for e in entries))


def select_target(wait, owner, now):
    entry = wait['targets'][0]
    wait.update(target=entry['target'], kind=entry['kind'])
    if entry['kind'] == 'agent' and entry['target'] != owner:
        wait.setdefault('deadline', now + wait['seconds'])
    else:
        wait.pop('deadline', None)


def still_working(root, agents, target, waiter, message_id):
    """True when the target registered its own wait or alarm after the message, aimed at someone else."""
    info = agents.get(target)
    if not info:
        return False
    try:
        own = read(wait_path(root, info))
    except ValueError:
        return False
    if not own.get('active') or own.get('cursor', -1) < message_id:
        return False
    targets = own.get('targets', [])
    if targets and not any(e['kind'] == 'agent' for e in targets):
        return False
    names = {waiter} | aliases(agents, waiter)
    return not any(e['kind'] == 'agent' and e['target'] in names for e in targets)


def release(wait, agents, owner, root, now, *, timeout=30):
    messages = events(caller(agents, owner), '--type', 'message', '--sql', f"id > {wait['cursor']}", timeout=timeout)
    names = aliases(agents, wait['agent'])
    for event in messages:
        data = event.get('data', event)
        if event['id'] <= wait['cursor'] or not names.intersection(data.get('delivered_to', [])):
            continue
        sender = data.get('from')
        # Bracketed senders are HCOM's own notices ([hcom-launcher], [hcom-events]): nobody answered.
        if not sender or sender == 'lat-watch' or sender.startswith('[') or sender in wait.get('answered', []):
            continue
        for entry in wait['targets']:
            info = agents.get(entry['target'], {})
            if entry['kind'] == 'agent' and sender in aliases(agents, entry['target']):
                if event['id'] <= entry.get('held', 0):
                    break
                if not entry['session'] or entry['session'] == info.get('session_id'):
                    progress_only = data.get('intent') in ('inform', 'ack')
                    if entry['target'] != owner or not progress_only:
                        if progress_only and still_working(root, agents, entry['target'], wait['agent'], event['id']):
                            entry['held'] = event['id']
                        else:
                            entry['replied'] = True
                            if progress_only:
                                entry['soft'] = event['id']
                            else:
                                entry.pop('soft', None)
                break
        else:
            if data.get('intent') not in ('inform', 'ack'):
                return True
    pending = decisions(root) if any(e['kind'] == 'decision' for e in wait['targets']) else {}
    remaining = []
    for entry in wait['targets']:
        target = entry['target']
        if entry.get('soft') and still_working(root, agents, target, wait['agent'], entry['soft']):
            entry.update(held=entry.pop('soft'), replied=False)
        if entry['kind'] == 'decision':
            if pending.get(target, {}).get('status') != 'pending':
                continue
        elif entry.get('replied') and (target == owner or agents.get(target, {}).get('status') != 'active'
                                       or turn(agents.get(target, {}))[0]):
            continue
        remaining.append(entry)
    for entry in wait['targets']:
        if entry not in remaining and entry['kind'] == 'agent':
            wait.setdefault('answered', []).extend(sorted(aliases(agents, entry['target'])))
    if not remaining:
        return True
    wait['targets'] = remaining
    if wait['target'] != remaining[0]['target']:
        select_target(wait, owner, now)
    return False


def extend_wait(root, owner, wait, now):
    watched = read(root / owner / 'state.json').get('agents', {})
    target = watched.get(wait['target'], {})
    other = read(root / 'waits' / target['wait_file']) if target.get('wait_file') else {}
    recent = target.get('stall', {}).get('since', 0)
    return (now < wait['deadline'] + 1800 and not other.get('active')
            and (target.get('busy') or now - recent < 1200))


def check_wait(root, owner, agent, agents, state, now, usable):
    path = root / 'waits' / state['wait_file']
    with locked(path):
        wait = read(path)
        if not wait.get('active') or wait.get('ledger') != state['ledger']:
            return False
        stall = state['stall']
        if wait['kind'] == 'alarm':
            if ('file' in wait and Path(wait['file']).exists() or 'pid' in wait and
                    (wait['start'] is None or process_start(wait['pid']) != wait['start'])):
                wait['due_at'] = min(now, wait['due_at'])
                write(path, wait)
            if now < wait['due_at']:
                return True
            if now - wait['due_at'] >= 600:
                notify(agents, owner, agent, 'Alarm expired undelivered: ' + wait['reason'])
                wait['expired'] = now
            elif not usable:
                return True
            else:
                if not inject(root, caller(agents, owner), agent, agents[agent], now, 'alarm-ring', '[lat-watch] Alarm: ' + wait['reason']):
                    return True
                stall['nudged'] = now
        elif release(wait, agents, owner, root, now):
            wait['expiries'] = 0
            state['stall'] = dict(since=now)
        elif now >= wait.get('deadline', float('inf')):
            if extend_wait(root, owner, wait, now):
                return True
            if not usable:
                return True
            if wait.get('expiries') and not wait.get('reported'):
                notify(agents, owner, agent, 'Repeated wait expiry for ' + wait['target'])
                wait['reported'] = True
                write(path, wait)
            if not inject(root, caller(agents, owner), agent, agents[agent], now, 'wait-expired', '[lat-watch] Wait expired: ' + wait['target']):
                return True
            wait['expiries'] = wait.get('expiries', 0) + 1
            stall['nudged'] = now
        else:
            write(path, wait)
            return True
        wait['active'] = False
        write(path, wait)
        return True
