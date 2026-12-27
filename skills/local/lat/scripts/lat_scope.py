"""Tell hcom what each controller and dispatched agent is responsible for, and how far it is.

One ledger is one source: its whole current state goes to `hcom scope sync`, which compares it with what
it holds and writes only a difference. So the watcher's next round repairs a missed write and lost data.
hcom only displays it, so nothing here ever fails a LAT action.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

import lat_duty
import lat_ledger
from _lat_common import shared_lat_dir
from lat_session import CLIENTS, changed_ledgers, session_path, write

LIMIT = 2  # seconds one LAT action may lose to hcom, whatever number of ledgers it changed
LIST_LIMIT = 5  # seconds `scope fill`, which holds up no other work, waits for the agent list
TITLE = 40


def read(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def short(agent):
    """hcom's base name: ledger rows hold it with or without the tag."""
    return str(agent or '').strip().lstrip('@').rsplit('-', 1)[-1]


def utc(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def caller_session(row, by):
    """The caller's own session when `by` is the caller, else None. A client started by another one can
    inherit its session variable, so the row's client decides which counts."""
    if short(by) != short(os.environ.get('HCOM_INSTANCE_NAME')):
        return None
    found = {client: sid for client, key in CLIENTS.items() if (sid := os.environ.get(key))}
    if row.get('client') in found:
        return found[row['client']]
    return next(iter(found.values())) if len(found) == 1 else None


def chain(path):
    """(own, running): the session record of this ledger's controller, and the one of the controller that
    runs its rows now: itself, its successor after a handover, or None when the round is over."""
    sid = path.stem.rsplit('-r', 1)[0]
    found = [r for client in CLIENTS if (r := read(session_path(client, sid))).get('version') == 2]
    own = next((r for r in found if Path(r['ledger']) == path), None)
    if not own:
        return (found[0] if found else None), None
    record, seen = own, set()
    while record['status'] != 'active':
        after = record.get('successor_client'), record.get('successor_session')
        if not all(after) or after in seen:
            return own, None
        seen.add(after)
        successor = read(session_path(*after))
        # A successor that started another round since then has let go of these rows.
        if not successor or successor.get('started_at_utc', '') > record.get('ended_at_utc', ''):
            return own, None
        record = successor
    return own, record


def ledgers(record):
    """The controller's ledger and every one handed over to it."""
    records = [r for p in session_path('codex', 'sid').parent.glob('*.json')
               if (r := read(p)).get('version') == 2 and r.get('successor_session')]
    result, wanted = [Path(record['ledger'])], [(record['client'], record['session_id'])]
    for key in wanted:
        for old in records:
            if (old.get('successor_client'), old['successor_session']) == key and Path(old['ledger']) not in result:
                result.append(Path(old['ledger']))
                wanted.append((old['client'], old['session_id']))
    return result


def moved_at(row):
    return max((h['at'] for h in row['history'] if h['action'] == 'reassign'), default='')


def held_since(row):
    return max(row.get('started_at') or row['assigned_at'], moved_at(row))


def holder(row, agent=None):
    """The key a learned session is kept under: a row can change hands."""
    return f"{row['id']}:{short(agent or row['agent'])}"


def session_of(row, known):
    return row.get('session_id') or known.get(holder(row))


def successors(row, rows):
    """The rows that took a done row's ticket on after it was done."""
    return [other for other in rows if other['agent'] and other['status'] != 'cancelled'
            and held_since(other) > row['done_at']]


def learn_sessions(doc, known, end):
    """Find the sessions of rows whose agent has not recorded its own. A name alone proves nothing, since
    another agent can have it by now: the agent must carry the row's launch tag or, after a reassign,
    have been running already when the controller gave the row to that name."""
    rows = [r for r in doc['items'] if r['agent'] and r['status'] != 'cancelled' and not session_of(r, known)
            and (r.get('tag') or moved_at(r))]
    if not rows:
        return
    try:
        # Part of the time, so a stuck list still leaves some for the rows that are known.
        code, text = run(['hcom', 'list', '--json'], '', (time.monotonic() + end) / 2)
        agents = [] if code else json.loads(text)
    except ValueError:
        return
    live = {a.get('base_name') or a['name']: a for a in agents if a.get('status') != 'inactive' and a.get('session_id')}
    for row in rows:
        agent, moved = live.get(short(row['agent'])), moved_at(row)
        if not agent:
            continue
        if moved:  # the row's tag is still its first agent's
            same = 0 < (agent.get('created_at') or 0) <= datetime.fromisoformat(moved).timestamp()
        else:
            same = agent.get('tag') == row['tag']
        if same:
            known[holder(row)] = agent['session_id']


def entries(doc, own, running, known):
    """The complete state of one ledger, in the format of `hcom scope sync`. A row whose agent's session is
    unknown is left out: hcom would give it to whoever has the name now."""
    workspace, result = Path(doc['workspace']), []
    repo = lat_ledger.tracker_repo(workspace) or ''
    project = shared_lat_dir(workspace).parent.name
    boss = short((running or own)['agent'])
    duty = read(lat_duty.duty_path(own['session_id'])) if running is own else {}
    if duty.get('text'):
        result.append(dict(id='controller', agent=boss, role='controller', project=project, tickets=[],
                           session_id=own['session_id'],
                           summary=lat_duty.shown_duty(duty['text']), controller=boss, stage='controller',
                           state='in_progress', directory=str(workspace), progress_at=utc(duty['time']),
                           resources=None))
    for row in doc['items']:
        if row['status'] in ('cancelled', 'unassigned') or not row['agent'] or not running and row['status'] != 'done':
            continue
        named = re.findall(r'(?<![\w&/])(?:([\w.-]+/[\w.-]+))?#?(\d+)\b', str(row['ticket']))
        repos = {name.lower() for name, _ in named}
        foreign = len(repos) == 1 and not repos & {'', repo.lower()}
        tickets = list(dict.fromkeys(number for _, number in named))
        title = ' '.join((row.get('title') or '').split())
        base = dict(role='worker', project=named[0][0].split('/')[1] if foreign else project, tickets=tickets,
                    summary=(title if len(title) <= TITLE else title[:TITLE - 1] + '…')
                    or f"{' '.join('#' + n for n in tickets) or row['ticket']} {row['stage']}"[:TITLE],
                    controller=boss, stage=row['stage'], directory=row['worktree'] or str(workspace),
                    resources=row.get('owned_resources') or None)
        moves = [h for h in row['history'] if h['action'] == 'reassign']
        former = {short(h['was']): h for h in moves if h.get('was')}
        former.pop(short(row['agent']), None)
        for name, move in former.items():
            if sid := move.get('was_session') or known.get(holder(row, name)):
                result.append(dict(base, id=f"row-{row['id']}-{name}", agent=name, session_id=sid,
                                   state='former', progress_at=utc(move['at'])))
        sid, done = session_of(row, known), row['status'] == 'done'
        if not sid:
            continue
        if done:
            later = successors(row, lat_ledger.same_ticket(doc, row['ticket']))
            if any(session_of(other, known) == sid for other in later):
                continue  # The same agent's next stage of this ticket stands for it.
            state = 'former' if any(short(other['agent']) != short(row['agent']) for other in later) else 'standby'
        else:
            state = 'blocked' if row['status'] == 'blocked' else 'in_progress'
        at = row['done_at'] if done else max(held_since(row), row.get('blocked_changed_at') or '')
        result.append(dict(base, id=f"row-{row['id']}", agent=short(row['agent']), session_id=sid, state=state,
                           progress_at=utc(at)))
    return result


def run(command, text, end):
    """(exit code, output), killing the whole process group at `end`. Files instead of pipes: a grandchild
    that keeps a pipe open would hold the caller past the limit."""
    with tempfile.TemporaryFile('w+') as given, tempfile.TemporaryFile('w+') as out, \
            tempfile.TemporaryFile('w+') as err:
        given.write(text)
        given.seek(0)
        process = subprocess.Popen(command, stdin=given, stdout=out, stderr=err, start_new_session=True)
        try:
            code = process.wait(max(0, end - time.monotonic()))
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise ValueError('hcom did not answer in time') from None
        stream = err if code else out
        stream.seek(0)
        return code, stream.read()


@contextmanager
def exclusive(path, end):
    """The last writer reads the ledger last, so an older state never replaces a newer one."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix('.lock').open('a') as lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= end:
                    raise ValueError('another write is still running') from None
                time.sleep(0.05)
        yield


def sync(path, end):
    """Send the ledger's state. Return what happened."""
    own, running = chain(path)
    if not own or own['agent'] == own['session_id']:
        return 'not on hcom'
    saved_path = path.parent.parent / 'scope' / path.name
    with exclusive(saved_path, end):
        own, running = chain(path)
        doc = read(path)
        if not doc or doc.get('recovery'):
            return 'unverified ledger'
        saved = read(saved_path)
        known = saved.setdefault('sessions', {})
        before = dict(known)
        learn_sessions(doc, known, end)
        text = json.dumps(dict(version=1, entries=entries(doc, own, running, known)), ensure_ascii=False)
        if known != before:
            write(saved_path, saved)
        code, error = run(['hcom', 'scope', 'sync', '--source', f'lat:{path.stem}'], text, end)
        if code:
            if run(['hcom', 'scope', '--help'], '', end)[0]:
                return 'hcom has no scope command'
            raise ValueError((error.strip().splitlines() or [f'exit {code}'])[-1])
        return 'sent'


def attempt(paths):
    """Sync each ledger within one shared limit. Return the result of each; at most one warning line."""
    end, results, failure = time.monotonic() + LIMIT, {}, None
    for path in paths:
        try:
            results[path] = sync(path, end)
        except FileNotFoundError as error:
            results[path] = f'{error.filename or "hcom"} not found'
        except Exception as error:  # noqa: BLE001 - a display never fails the action it describes
            results[path] = failure = ' '.join((str(error) or repr(error)).split())
    if failure:
        print(f'Warning: hcom scope not updated: {failure}. The running watcher retries.', file=sys.stderr)
    return results


def touch(record):
    """Send this controller's ledgers at the end of the command: its session or duty changed."""
    try:
        paths = ledgers(record)
    except (OSError, ValueError, KeyError):  # another session's damaged record
        paths = [Path(record['ledger'])]
    changed_ledgers.update(dict.fromkeys(paths))


def flush():
    """Send every ledger this process changed. Called after the ledger locks are released."""
    paths = list(changed_ledgers)
    changed_ledgers.clear()
    if paths:
        attempt(paths)


def reconcile(record):
    """The watcher's comparison, each round: hcom checks what it holds against the ledgers as they are now."""
    touch(record)
    flush()


def fill(args):
    """Send the current state of every active controller that hcom lists as running."""
    import lat_watch
    try:
        code, text = run(['hcom', 'list', '--json'], '', time.monotonic() + LIST_LIMIT)
        if code:
            raise ValueError((text.strip().splitlines() or [f'exit {code}'])[-1])
        agents = lat_watch.entries(text)
    except (OSError, ValueError) as error:
        print(f'hcom did not list its agents, so nothing was sent: {error}', file=sys.stderr)
        return 1
    failed = False
    for path in sorted(session_path('codex', 'sid').parent.glob('*.json')):
        record = read(path)
        if (record.get('version'), record.get('status')) != (2, 'active'):
            continue
        key = lat_watch.locate(agents, record['client'], record['session_id'], record['agent'])
        if not key or agents[key].get('status') == 'inactive':
            print(f"{record['agent']}: not running, skipped")
            continue
        for ledger in ledgers(record):
            result = attempt([ledger])[ledger]
            failed |= result != 'sent'
            print(f"{record['agent']} {ledger.stem}: {result}")
    return int(failed)


def register(groups):
    actions = groups.add_parser('scope', help='Show duties and dispatched work in hcom list').add_subparsers(
        dest='action', required=True)
    actions.add_parser('fill', help=fill.__doc__).set_defaults(func=fill)
