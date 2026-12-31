"""Everything the gate keeps, in one SQLite database (WAL): the small hot coordination state,
the run records and the other cold tables.

Queries go through the functions here. `with_state` hands its callback the hot state as a dict
whose cold sections (COLD) load from their own tables only when the callback asks for them.
"""

import contextlib
import fcntl
import json
import os
import signal
import sqlite3
import time
from _thread import _local
from datetime import datetime, timezone
from pathlib import Path

from .common import SIGNALS, is_number, now_iso, warn
from .config import REGISTRY_NAME, load_config, parse_registry, read_full_suites
from .host import gate_alive, holder_alive, reclaim_leftovers

DATABASE = 'suite-gate.db'
SCHEMA_VERSION = 2
BUSY_SECONDS = 10
RETENTION_SECONDS = 90 * 24 * 3600
LEDGER, ENVIRONMENT_FAULTS, STATE_FILE = 'ledger.jsonl', 'environment-faults.jsonl', 'state.json'
LEGACY_FILES = (LEDGER, STATE_FILE, ENVIRONMENT_FAULTS)

# The coordination state, one row per key. `light` of the old state file is not carried over.
HOT = {'seq': int, 'locks': dict, 'slots': list, 'waiters': list, 'remote': list, 'remote_cleaning': list,
       'remote_hosts': dict, 'remote_gaps': dict, 'brake': dict, 'host_cpu': list, 'reclaims': list,
       'background': dict}
# Sections of the state kept as one row per entry in a table of the same name.
COLD = {'cleanup': 'cleanup_stats', 'cleanup_issues': 'cleanup_issues', 'background_issues': 'background_issues',
        'environment_notices': 'environment_notices', 'environment_notice_pending': 'environment_notice_pending'}
RECLAIM_PROCESSES, RECLAIM_COMMAND_CHARS = 10, 200  # kept per reclaim; process_count has them all

SCHEMA = f"""
CREATE TABLE migrations (version INTEGER PRIMARY KEY, completed_at TEXT NOT NULL, archived_at TEXT);
CREATE TABLE hot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
{''.join(f'CREATE TABLE {table} (key TEXT PRIMARY KEY, value TEXT NOT NULL);' for table in COLD.values())}
CREATE TABLE environment_faults (id INTEGER PRIMARY KEY, project TEXT, envversion TEXT, at REAL, data TEXT NOT NULL);
CREATE INDEX faults_by_environment ON environment_faults (project, envversion, at);
CREATE TABLE estimate_plans (key TEXT PRIMARY KEY, at REAL NOT NULL, data TEXT NOT NULL);
CREATE TABLE records (
  id INTEGER PRIMARY KEY, finished REAL, kind TEXT, fingerprint TEXT, profile_key TEXT, purpose TEXT,
  tree TEXT, reusable INTEGER NOT NULL, content_changed INTEGER, command TEXT, rel_cwd TEXT,
  duration_s REAL, check_fingerprint TEXT, tests INTEGER, has_output INTEGER NOT NULL,
  has_profile INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX records_by_fingerprint ON records (fingerprint, kind, id);
CREATE INDEX records_by_finish ON records (finished);
CREATE INDEX records_by_purpose ON records (kind, purpose, tree, id);
CREATE INDEX records_with_output ON records (id) WHERE has_output = 1;
CREATE INDEX profiles ON records (profile_key, id) WHERE has_profile = 1;
CREATE INDEX runs_by_suite ON records (command, rel_cwd, id) WHERE kind IS NULL;
CREATE INDEX passed_checks ON records (check_fingerprint, id) WHERE check_fingerprint IS NOT NULL;
CREATE TABLE passed_tests (test INTEGER, record INTEGER, PRIMARY KEY (test, record)) WITHOUT ROWID;
CREATE INDEX passed_tests_by_record ON passed_tests (record);
CREATE INDEX passes_by_profile ON records (profile_key, id, duration_s) WHERE kind IS NULL AND reusable = 1;
CREATE INDEX passes_by_finish ON records (profile_key, finished) WHERE kind IS NULL AND reusable = 1;
CREATE INDEX passes_by_command ON records (command, id, duration_s) WHERE kind IS NULL AND reusable = 1;
"""


class StateNotReady(RuntimeError):
    """The files of the old gate cannot be taken over yet."""


def state_dir():
    if os.environ.get('SUITE_GATE_STATE_DIR'):
        return Path(os.environ['SUITE_GATE_STATE_DIR'])
    base = os.environ.get('XDG_STATE_HOME') or str(Path.home() / '.local/state')
    return Path(base) / 'suite-gate'


def state_elsewhere(evidence=False):
    """(here, usual, temporary_home) when checks in the normal shell miss these records.

    An implicit temporary state directory keeps the original HOME/XDG guard (retro B26).
    Evidence runs also report other differences, including explicit state directories.
    """
    explicit = os.environ.get('SUITE_GATE_STATE_DIR')
    if explicit and not evidence:
        return None
    import pwd
    import tempfile
    try:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    except KeyError:
        return None
    here, usual = state_dir().resolve(), (home / '.local/state/suite-gate').resolve()
    temporary_home = not explicit and (
        not os.environ.get('XDG_STATE_HOME') and Path.home().resolve() != home.resolve()
        or here.is_relative_to(Path(tempfile.gettempdir()).resolve()))
    return (here, usual, temporary_home) if here != usual and (evidence or temporary_home) else None

def parse_time(text):
    """Seconds since the epoch; a time without a zone is UTC. None when it is not a time."""
    try:
        moment = datetime.fromisoformat(text)
    except (TypeError, ValueError):
        return None
    return (moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).timestamp()


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def canonical_key(key):
    """A profile key as the text it is stored and looked up by."""
    return None if key is None else json.dumps(key, sort_keys=True)


@contextlib.contextmanager
def _signals_blocked():
    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)


@contextlib.contextmanager
def _file_lock(name):
    with open(state_dir() / name, 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextlib.contextmanager
def _transaction(db):
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
    except BaseException:
        db.execute('ROLLBACK')
        raise
    db.execute('COMMIT')


# Opening the database, and the one-time switch from the old files

def _connect():
    db = sqlite3.connect(state_dir() / DATABASE, timeout=BUSY_SECONDS, isolation_level=None)
    db.execute('PRAGMA synchronous = NORMAL')
    return db


def _legacy_files():
    return [path for path in (state_dir() / name for name in LEGACY_FILES) if path.exists()]


def _switched(db):
    """The migrations row of this version, None before the switch was committed."""
    try:
        return db.execute('SELECT completed_at, archived_at FROM migrations WHERE version = ?',
                          (SCHEMA_VERSION,)).fetchone()
    except sqlite3.OperationalError as exc:
        if 'no such table' in str(exc):
            return None
        raise


_open = _local()  # threading.local, without loading threading


@contextlib.contextmanager
def database(create=True):
    """The open database, switched over from the old files first; None when nothing was ever
    kept here and create is false. Used within another use of it in this thread, it is the same
    connection: closing the last one of the host writes the log back, which takes milliseconds."""
    directory = state_dir()
    if getattr(_open, 'directory', None) == directory:
        yield _open.db
        return
    if not create and not (directory / DATABASE).exists() and not _legacy_files():
        yield None
        return
    directory.mkdir(parents=True, exist_ok=True)
    try:
        db = _connect()
        try:
            done = _switched(db)
            if done is None or done[1] is None or _legacy_files():
                _switch(db)
            _open.directory, _open.db = directory, db
            yield db
        finally:
            _open.directory = _open.db = None
            db.close()
    except sqlite3.Error as exc:  # callers handle a gate that cannot be asked as RuntimeError
        raise RuntimeError(f'{directory / DATABASE}: {exc}') from exc


def _switch(db):
    """Take the old files over in one transaction, then put them aside. The marker in
    `migrations`, not the database file, says whether that transaction was committed. The state
    lock is held until the old files are gone: an old gate writes state.json under it, and would
    otherwise put back the file it read just before."""
    with _signals_blocked(), _file_lock('migration.lock'), _file_lock('state.lock'):
        done = _switched(db)
        if done is None:
            db.execute('PRAGMA journal_mode = WAL')
            db.execute('PRAGMA synchronous = FULL')  # on disk before the old files are moved
            with _transaction(db):
                for statement in filter(str.strip, SCHEMA.split(';')):
                    db.execute(statement)
                _import_state(db)
                _import_ledger(db)
                for fault in _read_lines(state_dir() / ENVIRONMENT_FAULTS):
                    _insert_fault(db, fault)
                db.execute('INSERT INTO migrations VALUES (?, ?, NULL)', (SCHEMA_VERSION, now_iso()))
        _archive_legacy(stray=bool(done and done[1]))
        if not (done and done[1]):
            with _transaction(db):
                db.execute('UPDATE migrations SET archived_at = ? WHERE version = ?', (now_iso(), SCHEMA_VERSION))
        db.execute('PRAGMA synchronous = NORMAL')


def _archive_legacy(stray):
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    for path in _legacy_files():
        target, number = path.with_name(f'{path.name}.v1-{stamp}'), 1
        while target.exists():
            number += 1
            target = path.with_name(f'{path.name}.v1-{stamp}-{number}')
        os.rename(path, target)
        if stray:
            warn(f'an old version of the gate wrote {path} after the switch to {DATABASE}; its content is '
                 f'not used and is kept as {target}. Update that installation')
    folder = os.open(state_dir(), os.O_RDONLY)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)


def _read_lines(path):
    """The JSON objects of an old file, one warning for all its damaged lines."""
    damaged = 0
    try:
        with open(path, 'rb') as lines:
            fcntl.flock(lines, fcntl.LOCK_SH)
            for line in lines:
                if not line.strip():
                    continue
                try:
                    value = json.loads(line)
                except ValueError:
                    value = None
                if isinstance(value, dict):
                    yield value
                else:
                    damaged += 1
    except FileNotFoundError:
        return
    if damaged:
        warn(f'{path}: {damaged} damaged line(s) skipped; the original file is kept')


def _import_ledger(db):
    oldest = time.time() - RETENTION_SECONDS
    for record in _read_lines(state_dir() / LEDGER):
        finished = _finished(record)
        if finished is not None and finished < oldest:
            continue
        try:
            _insert_record(db, record)
        except (TypeError, ValueError, LookupError, AttributeError, OverflowError, sqlite3.Error):
            # A record of a shape nobody writes must not stop the switch. What is left of it still
            # hides an older pass of the same content, as a run that proves nothing does.
            _insert_record(db, {name: record[name] for name in ('kind', 'fingerprint', 'time', 'finished')
                                if isinstance(record.get(name), str) and record[name].isascii()})


def _import_state(db):
    path = state_dir() / STATE_FILE
    try:
        old = json.loads(path.read_text())
    except FileNotFoundError:
        old = {}
    except ValueError:
        old = None
    if not isinstance(old, dict):
        warn(f'{path} is damaged: its state is not taken over; the original file is kept')
        old = {}
    # Old shapes that do not fit are left out rather than failing every later command.
    old = {key: value for key, value in old.items()
           if isinstance(value, HOT.get(key, dict)) and (key in HOT or key in COLD)}
    holders = [*old.get('locks', {}).values(), *old.get('slots', []), *old.get('waiters', [])]
    # A job on another host is taken over once its gate is gone. While that old gate runs, it
    # still settles the job in the old files.
    active = [h for h in holders if holder_alive(h)] + [
        h for key in ('remote', 'remote_cleaning') for h in old.get(key, []) if gate_alive(h)]
    if active:
        listed = '\n'.join(sorted({f"  {h.get('agent')}  {h.get('cwd')}  {h.get('command')}" for h in active}))
        raise StateNotReady(f'the state of the old gate in {state_dir()} is still in use, so it was not switched '
                            f'to {DATABASE} and nothing was changed. Wait until these runs ended:\n{listed}')
    old.update(locks={}, slots=[], waiters=[])
    old['cleanup'] = {key: unit for key, unit in old.get('cleanup', {}).items() if _unit_registered(unit)}
    for key in HOT:
        if key in old:
            _store_hot(db, key, old[key])
    for section, table in COLD.items():
        db.executemany(f'INSERT INTO {table} VALUES (?, ?)',
                       [(key, compact(value)) for key, value in old.get(section, {}).items()])


def _unit_registered(unit):
    """Whether the main checkout of the unit's project registers this full suite."""
    try:
        registry = parse_registry((Path(unit['project']) / REGISTRY_NAME).read_text())
        return any((s['cwd'], s['command']) == (unit['rel_cwd'], unit['command'])
                   for s in read_full_suites(registry))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


# The state

class State(dict):
    """The hot state; a section of COLD joins it when it is first asked for."""

    def __init__(self, db, hot):
        super().__init__(hot)
        self._db, self._loaded = db, {}

    def _load(self, key):
        if key in COLD and key not in self._loaded:
            rows = dict(self._db.execute(f'SELECT key, value FROM {COLD[key]}'))
            self._loaded[key] = rows
            super().__setitem__(key, {name: json.loads(value) for name, value in rows.items()})

    def __getitem__(self, key):
        self._load(key)
        return super().__getitem__(key)

    def __setitem__(self, key, value):
        self._load(key)  # what it replaces, so that entries left out are deleted
        super().__setitem__(key, value)

    def __contains__(self, key):
        return key in COLD or super().__contains__(key)

    def get(self, key, default=None):
        self._load(key)
        return super().get(key, default)

    def setdefault(self, key, default=None):
        self._load(key)
        return super().setdefault(key, default)

    def changed_entries(self):
        """(table, entries to write, keys to delete) for each cold section that changed."""
        for section, before in self._loaded.items():
            after = {key: compact(value) for key, value in self[section].items()}
            written = [(key, value) for key, value in after.items() if before.get(key) != value]
            deleted = [(key,) for key in before if key not in after]
            if written or deleted:
                yield COLD[section], written, deleted


def _hot_rows(db):
    return dict(db.execute('SELECT key, value FROM hot_state'))


def _hot_text(key, value):
    if key == 'reclaims':
        value = [dict(r, processes=[dict(p, command=str(p.get('command'))[:RECLAIM_COMMAND_CHARS])
                                    for p in r['processes'][:RECLAIM_PROCESSES]])
                 if isinstance(r.get('processes'), list) else r for r in value]
    return compact(value)


def _differs(key, value, before):
    if key == 'brake' and before is not None:
        # Its readings are new on every look and nobody reads the stored ones: a poll that
        # changes nothing else needs no write.
        old = json.loads(before)
        return any(value.get(name) != old.get(name) for name in ('on', 'since'))
    return _hot_text(key, value) != before


def _store_hot(db, key, value):
    db.execute('INSERT OR REPLACE INTO hot_state VALUES (?, ?)', (key, _hot_text(key, value)))


def with_state(change):
    """Run change(state) under the host-wide state lock, with dead holders pruned and
    leftovers past the grace period reclaimed. What it changed is committed in one transaction;
    an exception writes nothing."""
    # The lock file, not a write transaction, keeps others out: change() and the reclaim may
    # take longer than BUSY_SECONDS, and records can be written meanwhile.
    with _signals_blocked(), database() as db, _file_lock('state.lock'):
        before = _hot_rows(db)
        state = State(db, {key: json.loads(value) for key, value in before.items()})
        state.setdefault('seq', 0)
        state['locks'] = {k: v for k, v in state.get('locks', {}).items() if holder_alive(v)}
        state['slots'] = [h for h in state.get('slots', []) if holder_alive(h)]
        state['waiters'] = [h for h in state.get('waiters', []) if holder_alive(h)]
        state['remote'] = state.get('remote', [])
        for holder in state['remote']:  # its job there may run on: held until confirmed
            if holder.get('phase') != UNCONFIRMED and not gate_alive(holder):
                holder.update(phase=UNCONFIRMED, since=time.time())
        reclaim_leftovers(state, load_config())
        result = change(state)
        hot = [key for key in HOT if key in state and _differs(key, state[key], before.get(key))]
        cold = list(state.changed_entries())
        if hot or cold:
            with _transaction(db):
                for key in hot:
                    _store_hot(db, key, state[key])
                for table, written, deleted in cold:
                    db.executemany(f'INSERT OR REPLACE INTO {table} VALUES (?, ?)', written)
                    db.executemany(f'DELETE FROM {table} WHERE key = ?', deleted)
        return result


def read_state():
    """The shared state as last written, with its cold sections and without its lock or
    upkeep; {} when there is none."""
    with database(create=False) as db:
        if db is None:
            return {}
        state = State(db, {key: json.loads(value) for key, value in _hot_rows(db).items()})
        return {**{key: state[key] for key in COLD}, **state}


# The phase of a holder in state['remote'] whose job there was not seen ended: it keeps its
# share of that host's max_runs and its cache until a gate reaches the host and ends it.
UNCONFIRMED = 'unconfirmed'


# Run records: what a result is judged by is never cut; what is only shown has limits

RECORD_TAIL_BYTES, RECORD_WHY_BYTES, RECORD_LISTED, RECORD_FILES = 4096, 2048, 200, 50
TAIL_CUT, WHY_CUT = '[earlier output cut]\n', ' [cut]'


def _is_text(value):
    return isinstance(value, str) and bool(value)


def _is_flag(value):
    return isinstance(value, bool)


def _is_code(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_hashes(value):
    return isinstance(value, dict) and bool(value) and all(_is_text(v) for v in value.values())


def _is_rerun(item):
    # A group that ran outside Git has no fingerprint; no review can acknowledge it then.
    return (isinstance(item, dict) and _is_text(item.get('kind')) and _is_text(item.get('dir'))
            and 'fingerprint' in item and (item['fingerprint'] is None or _is_text(item['fingerprint']))
            and isinstance(item.get('failed_first'), list) and all(map(_is_text, item['failed_first'])))


def _is_reruns(value):
    return isinstance(value, list) and all(map(_is_rerun, value))


RUN_EVIDENCE = {'fingerprint': _is_text, 'exit_code': _is_code, 'content_changed': _is_flag, 'reusable': _is_flag}
AFFECTED_EVIDENCE = {'exit_code': _is_code, 'content_changed': _is_flag, 'reusable': _is_flag}
SUMMARY_EVIDENCE = {'purpose': _is_text, 'tree': _is_text, 'base': _is_text, 'run_id': _is_text,
                    'passed': _is_flag, 'content_changed': _is_flag, 'rerun_only': _is_reruns}


def record_kind(record):
    """The kind of a record, None for a run: a missing, null or empty one."""
    return record.get('kind') or None


def _covers_selection(record):
    """Whether there is a hash for exactly the tests the run selected. A record that does not
    say what it selected is taken at its hashes; one stored before may list the first ones only."""
    selected, hashes = record.get('selected_tests'), record['test_fingerprints']
    if selected is None:
        return True
    if not isinstance(selected, list) or not all(map(_is_text, selected)):
        return False
    total = record.get('selected_tests_total')
    if total is not None:
        return total == len(hashes) and set(selected) <= set(hashes)
    return set(selected) == set(hashes)


def missing_evidence(record):
    """The fields a record of its kind is judged by that it lacks, that are of another type or
    that do not cover what it ran."""
    kind, is_check = record_kind(record), 'check_fingerprint' in record
    if kind != 'affected':
        needed = {'kind': _is_text} if kind is not None and not _is_text(kind) else \
            {None: RUN_EVIDENCE, 'affected-summary': SUMMARY_EVIDENCE}.get(kind, {})
        return [name for name, valid in needed.items() if not valid(record.get(name))]
    needed = {**AFFECTED_EVIDENCE, **({'check_fingerprint': _is_text} if is_check else {'test_fingerprints': _is_hashes})}
    missing = [name for name, valid in needed.items() if not valid(record.get(name))]
    if not is_check and 'test_fingerprints' not in missing and not _covers_selection(record):
        missing.append('test_fingerprints')
    return missing


def passed_affected(record):
    return (record.get('kind') == 'affected' and record.get('exit_code') == 0
            and not record.get('content_changed') and not record.get('flaky'))


def _cut(text, limit, mark, keep_end=False):
    raw = text.encode(errors='replace')
    if len(raw) <= limit:
        return text
    room = limit - len(mark.encode())
    kept = raw[-room:] if keep_end else raw[:room]
    return mark + kept.decode(errors='ignore') if keep_end else kept.decode(errors='ignore') + mark


def _cut_reasons(why):
    """The first reasons of an affected run (test: [reason, ...]) that fit in RECORD_WHY_BYTES."""
    if len(compact(why).encode()) <= RECORD_WHY_BYTES:
        return why, False
    kept, used = {}, 2
    for test, reasons in why.items():
        used += len(compact({test: reasons}).encode())
        if used > RECORD_WHY_BYTES:
            break
        kept[test] = reasons
    return kept, True


def stored_form(record):
    """The record as it is kept: display fields within their limits, and a record that lacks
    evidence its kind is judged by marked so that no reader takes it for a pass."""
    kept, missing = dict(record), missing_evidence(record)  # judged before anything is cut
    if 'kind' in kept:
        kept['kind'] = record_kind(kept)
    if isinstance(kept.get('output_tail'), str):
        kept['output_tail'] = _cut(kept['output_tail'], RECORD_TAIL_BYTES, TAIL_CUT, keep_end=True)
    if isinstance(kept.get('why'), str):
        kept['why'] = _cut(kept['why'], RECORD_WHY_BYTES, WHY_CUT)
    elif isinstance(kept.get('why'), dict):
        total = len(kept['why'])
        kept['why'], cut = _cut_reasons(kept['why'])
        if cut:
            kept.update(why_total=total, why_truncated=True)
    for name in ('changed_files', 'selected_tests', 'trigger_files', 'groups'):
        if isinstance(kept.get(name), list) and len(kept[name]) > RECORD_LISTED:
            kept.update({f'{name}_total': len(kept[name]), name: kept[name][:RECORD_LISTED]})
    seconds = kept.get('file_seconds')
    if isinstance(seconds, dict) and len(seconds) > RECORD_FILES:
        slowest = sorted(seconds.items(), key=lambda item: -item[1] if is_number(item[1]) else 0)[:RECORD_FILES]
        kept.update(file_seconds=dict(slowest), file_seconds_total=len(seconds))
    if missing:
        kept['evidence_missing'] = missing
        # The field each kind's readers decide by; a run of unknown content counts as changed.
        kept.update({'affected': {'content_changed': True}, 'affected-summary': {'passed': False}}.get(
            kept.get('kind') if _is_text(kept.get('kind')) else None, {'reusable': False}))
    return kept


def record_fingerprint(record):
    return record.get('fingerprint') or record.get('reused_fingerprint')


def _finished(record):
    return next((at for at in (parse_time(record.get('finished')), parse_time(record.get('time')))
                 if at is not None), None)


def _test_number(test, fp):
    """Finds the records of a test's content; what it finds is compared again, so it need not be
    unique. It is stored, so every Python version must work out the same one."""
    import hashlib  # slow to load, and only affected runs need it
    return int.from_bytes(hashlib.blake2b(f'{test}\0{fp}'.encode(errors='replace'), digest_size=8).digest(),
                          'big', signed=True)


def _is_profile(profile):
    return (isinstance(profile, dict) and not profile.get('fallback') and is_number(profile.get('cpu_peak_cores'))
            and is_number(profile.get('mem_peak_bytes')))


def _insert_record(db, record):
    kept = stored_form(record)
    finished, reused = _finished(kept), passed_affected(kept)
    hashes = kept.get('test_fingerprints') if reused and 'check_fingerprint' not in kept else None

    def text(name):
        return kept[name] if isinstance(kept.get(name), str) else None
    fp, changed, duration = record_fingerprint(kept), kept.get('content_changed'), kept.get('duration_s')
    row = {'finished': time.time() if finished is None else finished, 'kind': text('kind'),
           'fingerprint': fp if isinstance(fp, str) else None, 'profile_key': canonical_key(kept.get('profile_key')),
           'purpose': text('purpose'), 'tree': text('tree'), 'reusable': int(_passed(kept)),
           'content_changed': int(changed) if isinstance(changed, bool) else None, 'command': text('command'),
           'rel_cwd': text('rel_cwd'), 'duration_s': float(duration) if is_number(duration) else None,
           'check_fingerprint': text('check_fingerprint') if reused else None, 'tests': hashes and len(hashes),
           'has_output': int(isinstance(kept.get('failure_output'), dict)),
           'has_profile': int(_is_profile(kept.get('profile'))), 'data': compact(kept)}
    added = db.execute(f"INSERT INTO records ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", tuple(row.values()))
    db.executemany('INSERT OR IGNORE INTO passed_tests VALUES (?, ?)',
                   [(_test_number(test, fp), added.lastrowid) for test, fp in (hashes or {}).items()])


def _passed(record):
    """Whether a run (a record without a kind) is a pass to reuse: all its evidence says so."""
    return (record_kind(record) is None and not missing_evidence(record) and record['reusable']
            and record['exit_code'] == 0 and not record['content_changed'])


def _insert_fault(db, event):
    db.execute('INSERT INTO environment_faults (project, envversion, at, data) VALUES (?, ?, ?, ?)',
               (event.get('project'), event.get('envversion'), parse_time(event.get('time')), compact(event)))


def append_record(record, filename=LEDGER):
    """Add a run record, or with ENVIRONMENT_FAULTS an environment fault; runs that finished
    more than 90 days ago go at the same time."""
    with _signals_blocked(), database() as db, _transaction(db):
        if filename == ENVIRONMENT_FAULTS:
            _insert_fault(db, record)
        else:
            _insert_record(db, record)
            old = (time.time() - RETENTION_SECONDS,)
            db.execute('DELETE FROM passed_tests WHERE record IN (SELECT id FROM records WHERE finished < ?)', old)
            db.execute('DELETE FROM records WHERE finished < ?', old)


def _select(query, values=()):
    with database(create=False) as db:
        return [] if db is None else db.execute(query, values).fetchall()


def _records(where='', values=(), limit=None):
    """The records of a query on an index, oldest first; with limit, the newest that many."""
    rows = _select(f'SELECT data FROM records {where} ORDER BY id DESC' + (' LIMIT ?' if limit is not None else ''),
                   (*values, *(() if limit is None else (max(0, limit),))))
    return [json.loads(data) for data, in reversed(rows)]


def read_records(filename=LEDGER):
    """Every record, oldest first. For one content, suite or purpose use the queries below."""
    return recent_faults(None) if filename == ENVIRONMENT_FAULTS else _records()


def recent_records(limit, fp_prefix=None):
    """The newest records, of contents whose fingerprint starts with fp_prefix when given."""
    if not fp_prefix:
        return _records(limit=limit)
    return _records('WHERE fingerprint >= ? AND fingerprint < ?', (fp_prefix, fp_prefix + '\U0010ffff'), limit)


def recent_failure_outputs(limit, fp_prefix=None):
    """The newest records that kept the full output of a failure."""
    if not fp_prefix:
        return _records('WHERE has_output = 1', limit=limit)
    return _records('WHERE fingerprint >= ? AND fingerprint < ? AND has_output = 1',
                    (fp_prefix, fp_prefix + '\U0010ffff'), limit)


def recent_faults(limit):
    rows = _select('SELECT data FROM environment_faults ORDER BY id DESC LIMIT ?',
                   (-1 if limit is None else max(0, limit),))
    return [json.loads(data) for data, in reversed(rows)]


def runs_of(fp):
    """The runs of this content (records without a kind), oldest first."""
    return _records('WHERE fingerprint = ? AND kind IS NULL', (fp,))


def affected_summaries(purpose, tree):
    """The affected summaries with this purpose for this content, oldest first."""
    return _records("WHERE kind = 'affected-summary' AND purpose = ? AND tree = ?", (purpose, tree))


def reusable_record(fp, records=None):
    """The latest record for this content when it passed; None when it failed, lacks evidence
    or is absent.

    Records whose content changed mid-run describe no single content and are skipped, as
    are affected-test runs and reuse notes (records with a `kind`).
    """
    if records is None:
        records = _records('WHERE fingerprint = ? AND kind IS NULL AND content_changed IS NOT 1', (fp,), 1)
    for record in reversed(records):
        if record.get('kind'):
            continue
        if record.get('fingerprint') == fp and record.get('content_changed') is not True:
            return record if _passed(record) else None
    return None


def last_pass_time(key):
    """When the suite with this profile key last passed (seconds since the epoch), or None."""
    [[at]] = _select('SELECT max(finished) FROM records WHERE profile_key = ? AND kind IS NULL AND reusable = 1',
                     (canonical_key(key),)) or [[None]]
    return at


def last_pass_duration(*, key=None, command=None):
    """How long the latest pass of a suite, or of a command anywhere, took; None without one."""
    column, value = ('command', command) if key is None else ('profile_key', canonical_key(key))
    rows = _select(f'SELECT duration_s FROM records WHERE {column} = ? AND kind IS NULL AND reusable = 1 '
                   'AND duration_s IS NOT NULL ORDER BY id DESC LIMIT 1', (value,))
    return rows[0][0] if rows else None


def recent_profiles(key, limit):
    """The newest measured profiles of what this profile key names, newest first."""
    return [record['profile'] for record in reversed(_records(
        'WHERE profile_key = ? AND has_profile = 1', (canonical_key(key),), limit))]


def suite_runs(rel, command):
    """Every run of this command in this directory, in any repository, newest first."""
    return _records('WHERE command = ? AND rel_cwd = ? AND kind IS NULL', (command, rel))[::-1]


def passed_check(fp):
    """The newest passing affected record of a check with this fingerprint, or None."""
    return next(iter(_records('WHERE check_fingerprint = ?', (fp,), 1)), None)


def passed_test_records(left, spare):
    """The passing affected records, newest first, that ran a test of `left` ({test: hash}) on
    that content and at most `spare` tests on other content. The caller takes tests out of
    `left` as it goes on: a record with none of those still there is not read."""
    numbers = {_test_number(test, fp): test for test, fp in left.items()}
    ran, wanted = {}, list(numbers)
    for start in range(0, len(wanted), 500):
        some = wanted[start:start + 500]
        for number, record, tests in _select(
                'SELECT p.test, p.record, r.tests FROM passed_tests p JOIN records r ON r.id = p.record '
                f"WHERE p.test IN ({', '.join('?' * len(some))})", some):
            ran.setdefault(record, (tests, []))[1].append(numbers[number])
    for record in sorted(ran, reverse=True):
        tests, same = ran[record]
        if tests - len(same) <= spare and any(test in left for test in same):
            yield from _records('WHERE id = ?', (record,))


def fingerprint_evidence(fp_prefix):
    """The newest result of each content whose fingerprint starts so, at most 10 contents: what
    a fingerprint named as evidence is judged by. Reuse notes are no result, however many there
    are; `passed` is false when the record lacks evidence its kind needs."""
    newest = _select("SELECT max(id) FROM records WHERE fingerprint >= ? AND fingerprint < ? "
                     "AND kind IS NOT 'reuse' GROUP BY fingerprint LIMIT 10", (fp_prefix, fp_prefix + '\U0010ffff'))
    found = [record for number, in newest for record in _records('WHERE id = ?', (number,))]
    return [dict({name: record.get(name) for name in ('fingerprint', 'kind', 'record_id', 'time', 'exit_code',
                                                      'content_changed', 'reusable', 'rerun_only', 'evidence_missing')},
                 passed=_passed(record) if record_kind(record) is None else
                 record.get('exit_code') == 0 and not record.get('content_changed') and not record.get('evidence_missing'))
            for record in found]


def records_version():
    """A value that changes whenever a record is added; None before the first."""
    rows = _select('SELECT max(id) FROM records')
    return rows[0][0] if rows else None


ESTIMATE_PLANS = 32  # commits whose suites `estimate` remembers


def estimate_plan(key, work_out):
    """What work_out() returned for this key before, else its result now, kept unless None."""
    rows = _select('SELECT data FROM estimate_plans WHERE key = ?', (key,))
    if rows:
        return json.loads(rows[0][0])
    plan = work_out()
    if plan is not None:
        with _signals_blocked(), database() as db, _transaction(db):
            db.execute('INSERT OR REPLACE INTO estimate_plans VALUES (?, ?, ?)', (key, time.time(), compact(plan)))
            db.execute('DELETE FROM estimate_plans WHERE key NOT IN '
                       '(SELECT key FROM estimate_plans ORDER BY at DESC LIMIT ?)', (ESTIMATE_PLANS,))
    return plan


ENV_NOTICE_SECONDS = 24 * 60 * 60
ENV_NOTICE_TIMEOUT = 10


@contextlib.contextmanager
def notice_lock():
    """Held while an environment notice is sent, so that two gates never send the same one."""
    state_dir().mkdir(parents=True, exist_ok=True)
    with _file_lock('environment-notices.lock'):
        yield


def notice_status(key):
    """(whether the notice was delivered in the quiet window, its unconfirmed attempt or None).
    An attempt stays until settle_notice(): its age says nothing about its delivery."""
    def look(state):
        now = time.time()
        sent = state['environment_notices'] = {
            k: at for k, at in state['environment_notices'].items() if now - at < ENV_NOTICE_SECONDS}
        return key in sent, state['environment_notice_pending'].get(key)
    return with_state(look)


def start_notice(key, attempt):
    with_state(lambda state: state['environment_notice_pending'].update({key: attempt}))


def settle_notice(key, delivered_at=None):
    """Drop the attempt; a confirmed delivery starts the quiet window, from now on."""
    def change(state):
        state['environment_notice_pending'].pop(key, None)
        if delivered_at is not None:
            state['environment_notices'][key] = time.time()
    with_state(change)


FAILURE_DIR = 'failures'  # the output files of runs, live and kept
FAILURE_SPOOL_BYTES = 32 * 1024 * 1024  # the live copy of a run's output stops growing here


def quiet_seconds(holder):
    """How long a running suite has printed nothing, from its live output file; None when that
    cannot be told (no file, or the file is full). A process that exists and uses CPU can still
    be stuck: a worker spun for 2 h 45 min while the wait was renewed twice (retro B30)."""
    try:
        files = [f.stat() for f in (state_dir() / FAILURE_DIR).glob(f"live-{holder.get('pid')}-*.log")]
    except OSError:
        return None
    live = [f for f in files if f.st_size < FAILURE_SPOOL_BYTES]
    return round(max(0.0, time.time() - max(f.st_mtime for f in live)), 1) if live else None
