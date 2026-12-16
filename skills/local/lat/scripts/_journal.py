"""Locked append-only ledger. The snapshot is a disposable board projection."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import sys
import tempfile

from lat_session import serialize, write

ZERO = dict(seq=0, hash='0' * 64)


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()


def digest(data):
    return hashlib.sha256(encode(data)).hexdigest()


def sync(stream):
    stream.flush()
    os.fsync(stream.fileno())


@contextmanager
def locked(path):
    if path.suffix != '.json':
        raise ValueError('Give the .json snapshot path as --ledger')
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix('.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def append(path, tip, doc, action):
    if path.with_suffix('.rollback').exists():
        raise ValueError('Round frozen for rollback. Continue on the legacy ledger.')
    entry = dict(seq=tip['seq'] + 1, prev=tip['hash'], action=action, doc=doc)
    entry['hash'] = digest(entry)
    with path.with_suffix('.jsonl').open('ab') as log:
        log.write(encode(entry) + b'\n')
        sync(log)
    write(path.with_suffix('.tip'), dict(seq=entry['seq'], hash=entry['hash']))
    write(path, doc)


def load(path):
    """Caller holds the lock through any subsequent append."""
    log = path.with_suffix('.jsonl')
    anchor = path.with_suffix('.tip')
    tip = json.loads(anchor.read_text()) if anchor.exists() else ZERO
    raw = log.read_bytes() if log.exists() else b''
    lines = raw.splitlines(keepends=True)
    last, doc, offset = ZERO, None, 0
    for index, line in enumerate(lines, 1):
        if not line.endswith(b'\n') and last == tip:
            print(f'Discarding partial line {index}', file=sys.stderr)
            with log.open('r+b') as stream:
                stream.truncate(offset)
                sync(stream)
            lines.pop()
            break
        try:
            entry = json.loads(line)
            if encode(entry) + b'\n' != line:
                break
            fingerprint = entry.pop('hash')
            if (entry['seq'] != index or entry['prev'] != last['hash']
                    or fingerprint != digest(entry)
                    or (index == tip['seq'] and fingerprint != tip['hash'])):
                break
            doc = entry['doc']
        except (ValueError, KeyError, TypeError, AttributeError):
            break
        last = dict(seq=index, hash=fingerprint)
        offset += len(line)
    invalid = lines[last['seq']:]
    recovery = path.with_suffix('.recovery')
    if invalid or last['seq'] < tip['seq']:
        if not recovery.exists():
            # The snapshot can suggest extra IDs to ask about, never restore evidence.
            prefix = {row['id']: row for row in (doc or {}).get('items', [])}
            ids = set(prefix)
            try:
                recent = {r['id']: r for r in json.loads(path.read_text())['items']
                          if isinstance(r['id'], int) and r['id'] > 0}
                ids.update(recent)
                if invalid and lines[-1].endswith(b'\n'):
                    changed = {i for i in ids if prefix.get(i) != recent.get(i)}
                    ids = changed or ids
            except (OSError, ValueError, TypeError, KeyError):
                pass
            pending = dict(rows=sorted(ids) or [0], confirmed={}, base=last)
            if not invalid or (last['seq'] < tip['seq'] and not lines[-1].endswith(b'\n')):
                pending.update(missing=[last['seq'] + 1, tip['seq']], count=tip['seq'] - last['seq'])
            write(recovery, pending)
        if invalid:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.stem + '.discarded-',
                                             delete=False) as saved:
                saved.writelines(invalid)
                sync(saved)
            for number, line in enumerate(invalid, last['seq'] + 1):
                print(f'{saved.name} line {number}: {line.decode(errors="replace").rstrip()}', file=sys.stderr)
            with log.open('r+b') as stream:
                stream.truncate(offset)
                sync(stream)
    if recovery.exists():
        pending = json.loads(recovery.read_text())
        if pending['base'] == last:
            return last, doc, pending
        # The confirmation reached disk just before cleanup was interrupted.
        if not doc or not doc['history'] or doc['history'][-1].get('recovery') != pending:
            raise ValueError('Ledger changed during recovery. Inspect the archived lines.')
        recovery.unlink()
    if not doc:
        raise ValueError(f'No ledger history at {path}')
    if last != tip:
        write(anchor, last)
    if not path.exists() or path.read_bytes() != serialize(doc):
        write(path, doc)
    return last, doc, None


def projection(path, doc, pending):
    """Never expose suspect evidence to consumers of the board snapshot."""
    rows = [dict(row, status='blocked', blocked_reason='unverified', verification='unverified',
                 evidence={}, prior_status=row['status'],
                 authorization='unverified') if row['id'] in pending['rows'] else row
            for row in doc['items']]
    view = dict(doc, items=rows, recovery=pending, authorization='unverified',
                completion='unverified', evidence='unverified')
    write(path, view)
    return view


def confirm(path, doc, pending, row, reason, by):
    if row not in pending['rows'] or not reason.strip() or by != doc['orchestrator']:
        raise ValueError('The controller must confirm a listed row with --reason TEXT')
    pending['confirmed'][str(row)] = dict(reason=reason, by=by)
    recovery = path.with_suffix('.recovery')
    write(recovery, pending)
    if all(str(key) in pending['confirmed'] for key in pending['rows']):
        doc['history'].append(dict(action='confirm', recovery=pending))
        write(path.with_suffix('.tip'), pending['base'])
        append(path, pending['base'], doc, 'confirm')
        recovery.unlink()
    else:
        projection(path, doc, pending)
