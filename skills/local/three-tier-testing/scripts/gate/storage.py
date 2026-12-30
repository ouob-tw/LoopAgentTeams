"""Everything the gate keeps: the shared state, the run records, environment faults and notices."""

import contextlib
import fcntl
import json
import os
import signal
import tempfile
import time
from pathlib import Path

from .common import SIGNALS
from .config import load_config
from .host import gate_alive, holder_alive, reclaim_leftovers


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
    try:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    except KeyError:
        return None
    here, usual = state_dir().resolve(), (home / '.local/state/suite-gate').resolve()
    temporary_home = not explicit and (
        not os.environ.get('XDG_STATE_HOME') and Path.home().resolve() != home.resolve()
        or here.is_relative_to(Path(tempfile.gettempdir()).resolve()))
    return (here, usual, temporary_home) if here != usual and (evidence or temporary_home) else None


def with_state(change):
    """Run change(state) under the host-wide state lock, with dead holders pruned and
    leftovers past the grace period reclaimed."""
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / 'state.json'
    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        with open(directory / 'state.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                state = json.loads(path.read_text())
            except (FileNotFoundError, ValueError):
                state = {}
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
            tmp = path.with_suffix('.tmp')
            tmp.write_text(json.dumps(state, indent=1))
            os.replace(tmp, path)
            return result
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)


def append_record(record, filename='ledger.jsonl'):
    directory = state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        with open(directory / filename, 'a') as ledger:
            fcntl.flock(ledger, fcntl.LOCK_EX)
            ledger.write(json.dumps(record, ensure_ascii=False) + '\n')
            ledger.flush()
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)


def read_records(filename='ledger.jsonl'):
    path = state_dir() / filename
    try:
        with open(path) as ledger:
            fcntl.flock(ledger, fcntl.LOCK_SH)
            lines = ledger.read().splitlines()
    except FileNotFoundError:
        return []
    records = []
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if isinstance(record, dict):
            records.append(record)
    return records


ENVIRONMENT_FAULTS = 'environment-faults.jsonl'


def record_fingerprint(record):
    return record.get('fingerprint') or record.get('reused_fingerprint')


def reusable_record(fp, records=None):
    """The latest record for this content when it passed; None when it failed or is absent.

    Records whose content changed mid-run describe no single content and are skipped, as
    are affected-test runs and reuse notes (records with a `kind`).
    """
    for record in reversed(read_records() if records is None else records):
        if record.get('kind'):
            continue
        if record.get('fingerprint') == fp and not record.get('content_changed'):
            return record if record.get('reusable') else None
    return None


# The phase of a holder in state['remote'] whose job there was not seen ended: it keeps its
# share of that host's max_runs and its cache until a gate reaches the host and ends it.
UNCONFIRMED = 'unconfirmed'


def _last_durations(records, match):
    return [r['duration_s'] for r in records
            if not r.get('kind') and r.get('reusable') and r.get('duration_s') is not None and match(r)]


ENV_NOTICE_SECONDS = 24 * 60 * 60
ENV_NOTICE_TIMEOUT = 10


def read_state():
    """The shared state as last written, without its lock or upkeep; {} when there is none."""
    try:
        state = json.loads((state_dir() / 'state.json').read_text())
    except (OSError, ValueError):
        return {}
    return state if isinstance(state, dict) else {}


def records_version():
    """A value that changes whenever a record is added; None before the first."""
    try:
        stat = (state_dir() / 'ledger.jsonl').stat()
    except OSError:
        return None
    return stat.st_size, stat.st_mtime_ns


@contextlib.contextmanager
def notice_lock():
    """Held while an environment notice is sent, so that two gates never send the same one."""
    with open(state_dir() / 'environment-notices.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def notice_status(key):
    """(whether the notice was delivered in the quiet window, its unconfirmed attempt or None)."""
    def look(state):
        now = time.time()
        sent = state['environment_notices'] = {
            k: at for k, at in state.get('environment_notices', {}).items() if now - at < ENV_NOTICE_SECONDS}
        pending = state['environment_notice_pending'] = {
            k: attempt for k, attempt in state.get('environment_notice_pending', {}).items()
            if now - attempt['started'] < ENV_NOTICE_SECONDS + ENV_NOTICE_TIMEOUT}
        return key in sent, pending.get(key)
    return with_state(look)


def start_notice(key, attempt):
    with_state(lambda state: state['environment_notice_pending'].update({key: attempt}))


def settle_notice(key, delivered_at=None):
    """Drop the attempt; a delivery time starts the quiet window."""
    def change(state):
        state['environment_notice_pending'].pop(key, None)
        if delivered_at is not None:
            state['environment_notices'][key] = delivered_at
    with_state(change)
