"""Tell hcom what each controller and dispatched agent is responsible for, and how far it is.

One ledger is one source: its whole current state goes to `hcom scope sync`, so the next write repairs
a missed one. hcom only displays it, so nothing here ever fails a LAT action.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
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


def held_since(row):
    moves = [h['at'] for h in row['history'] if h['action'] == 'reassign']
    return max([row.get('started_at') or row['assigned_at'], *moves])


def holder(row, agent=None):
    """The key a learned session is kept under: a row can change hands."""
    return f"{row['id']}:{short(agent or row['agent'])}"


def taken_over(row, rows):
    """Whether a done row's ticket went to someone else in a row opened after it was done."""
    return any(other['agent'] and other['status'] != 'cancelled' and short(other['agent']) != short(row['agent'])
               and held_since(other) > row['done_at'] for other in rows)


def learn_sessions(doc, known, end):
    """Rows whose agent has not recorded its session itself: take the one of the agent that has the name
    now, unless it was launched after the row was its work, so it is another one. '' marks no answer."""
    rows = [r for r in doc['items'] if r['agent'] and r['status'] != 'cancelled' and 'session_id' not in r
            and holder(r) not in known]
    if not rows:
        return
    code, text = run(['hcom', 'list', '--json'], '', end)
    if code:
        return
    live = {a.get('base_name') or a['name']: a for a in json.loads(text) if a.get('status') != 'inactive'}
    for row in rows:
        agent, done = live.get(short(row['agent'])), row['status'] == 'done'
        since = row['done_at'] if done else held_since(row)
        if agent and agent.get('created_at', 0) > datetime.fromisoformat(since).timestamp():
            if done or row['started_at']:  # else it was launched for this row
                known[holder(row)] = ''
        elif agent and agent.get('session_id'):
            known[holder(row)] = agent['session_id']
        elif done:
            known[holder(row)] = ''


def entries(doc, own, running, known):
    """The complete state of one ledger, in the format of `hcom scope sync`."""
    workspace, result = Path(doc['workspace']), []
    repo = lat_ledger.tracker_repo(workspace) or ''
    project = shared_lat_dir(workspace).parent.name
    boss = short((running or own)['agent'])
    duty = read(lat_duty.duty_path(own['session_id'])) if running is own else {}
    if duty.get('text'):
        # hcom may list agy without a session; it then binds the entry to the live agent of that name.
        result.append(dict(id='controller', agent=boss, role='controller', project=project, tickets=[],
                           session_id=own['session_id'] if own['client'] != 'agy' else None,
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
        former = {short(h['was']): h for h in moves if h.get('was') and 'was_session' in h}
        former.pop(short(row['agent']), None)
        for name, move in former.items():
            result.append(dict(base, id=f"row-{row['id']}-{name}", agent=name, session_id=move['was_session'] or known.get(holder(row, name)) or None,
                               state='former', progress_at=utc(move['at'])))
        done = row['status'] == 'done'
        sid = row['session_id'] if 'session_id' in row else known.get(holder(row))
        if 'session_id' not in row and (sid == '' or done and not sid):
            continue  # Nobody can say who that was; the name may be another agent's by now.
        if done:
            state = 'former' if taken_over(row, lat_ledger.same_ticket(doc, row['ticket'])) else 'standby'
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
            raise ValueError(f'hcom did not answer within {LIMIT} seconds') from None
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


def sync(path, end, force=False):
    """Send the ledger's state when it differs from what hcom last stored. Return what happened."""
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
        digest = hashlib.sha256(text.encode()).hexdigest()
        if not force and saved.get('sent') == digest:
            if known != before:
                write(saved_path, saved)
            return 'unchanged'
        # A write cut off at the limit may still have been stored: until one succeeds nothing counts as sent.
        if saved.pop('sent', None) or known != before:
            write(saved_path, saved)
        code, error = run(['hcom', 'scope', 'sync', '--source', f'lat:{path.stem}'], text, end)
        if code:
            if run(['hcom', 'scope', '--help'], '', end)[0]:
                return 'hcom has no scope command'
            raise ValueError((error.strip().splitlines() or [f'exit {code}'])[-1])
        write(saved_path, dict(saved, sent=digest))
        return 'sent'


def attempt(paths, force=False):
    """Sync each ledger within one shared limit. Return the result of each; at most one warning line."""
    end, results, failure = time.monotonic() + LIMIT, {}, None
    for path in paths:
        try:
            results[path] = sync(path, end, force)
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
    """The watcher's comparison: what hcom last stored against the ledgers as they are now."""
    touch(record)
    flush()


def fill(args):
    """Send the current state of every active controller that hcom lists as running."""
    import lat_watch
    agents = lat_watch.roster()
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
            result = attempt([ledger], force=True)[ledger]
            failed |= result != 'sent'
            print(f"{record['agent']} {ledger.stem}: {result}")
    return int(failed)


def register(groups):
    actions = groups.add_parser('scope', help='Show duties and dispatched work in hcom list').add_subparsers(
        dest='action', required=True)
    actions.add_parser('fill', help=fill.__doc__).set_defaults(func=fill)
