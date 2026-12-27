"""Locked append-only ledger. The snapshot is a disposable board projection.

A line of the journal holds what one write changed; the first line holds the whole document. Ledgers
from before that (#1053) hold the whole document on every line, under other file names, and are
converted at their next write. Tools from before it find no history in a converted ledger.
"""
from collections import namedtuple
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import sys
import tempfile

from lat_session import changed_ledgers, serialize, write

ZERO = dict(seq=0, hash='0' * 64)
# A full check saves its progress this often, so a reader ended at a time limit is resumed.
CHECKPOINT_BYTES = 4 * 1024 * 1024


Files = namedtuple('Files', 'log tip recovery')
FULL = Files('.jsonl', '.tip', '.recovery')
DELTA = Files('.delta', '.delta-tip', '.delta-recovery')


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


def names(path):
    """The format that counts. Whole-document files win while any of them holds something.

    A converted ledger keeps an empty `.jsonl`: older tools then refuse to read, write or activate it.
    """
    log = path.with_suffix(FULL.log)
    full = (log.exists() and log.stat().st_size or path.with_suffix(FULL.tip).exists()
            or path.with_suffix(FULL.recovery).exists())
    return FULL if full else DELTA


def files(path):
    return Files(*map(path.with_suffix, names(path)))


def difference(before, after):
    """Changed top-level keys, and only the changed or added rows of a list."""
    change = dict(gone=[key for key in before if key not in after], set={}, rows={})
    for key, value in after.items():
        old = before.get(key)
        if key in before and encode(old) == encode(value):
            continue
        if isinstance(old, list) and isinstance(value, list) and len(value) >= len(old):
            change['rows'][key] = [[index, row] for index, row in enumerate(value)
                                   if index >= len(old) or encode(old[index]) != encode(row)]
        else:
            change['set'][key] = value
    return {key: value for key, value in change.items() if value}


def apply(before, change):
    """A new document. Its keys are sorted, as they are when a whole document is read back."""
    doc = {key: value for key, value in before.items() if key not in change.get('gone', [])}
    doc.update(change.get('set', {}))
    for key, rows in change.get('rows', {}).items():
        doc[key] = list(doc[key])
        for index, row in rows:
            doc[key][index:index + 1] = [row]
    return dict(sorted(doc.items()))


def seal(tip, action, content):
    """(tip, line) of the entry that follows `tip`."""
    entry = dict(content, seq=tip['seq'] + 1, prev=tip['hash'], action=action)
    entry['hash'] = digest(entry)
    return dict(seq=entry['seq'], hash=entry['hash']), encode(entry) + b'\n'


def step(tip, action, before, doc):
    """(tip, line) holding what changed since `before`, the whole document when there is none."""
    if before is None:
        return seal(tip, action, dict(doc=doc))
    change = difference(before, doc)
    if encode(apply(before, change)) != encode(doc):
        raise ValueError('The change does not rebuild the ledger. Nothing was written.')
    return seal(tip, action, dict(change=change))


def entries(lines, last=ZERO, doc=None, tip=ZERO):
    """(tip, action, document, line) of each entry, up to the first one that does not verify."""
    for line in lines:
        try:
            entry = json.loads(line)
            if encode(entry) + b'\n' != line:
                return
            fingerprint = entry.pop('hash')
            if (entry['seq'] != last['seq'] + 1 or entry['prev'] != last['hash']
                    or fingerprint != digest(entry)
                    or (entry['seq'] == tip['seq'] and fingerprint != tip['hash'])):
                return
            doc = entry['doc'] if 'doc' in entry else apply(doc, entry['change'])
            action = entry['action']
        except (ValueError, KeyError, TypeError, AttributeError):
            return
        last = dict(seq=entry['seq'], hash=fingerprint)
        yield last, action, doc, line


def place(source, target):
    os.replace(source, target)
    directory = os.open(target.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def keep(path, suffix):
    """Rename a file that no longer counts. Nothing is deleted or overwritten."""
    source = path.with_suffix(suffix)
    if source.exists():
        number = 1
        while (target := path.with_suffix(f'{suffix}-kept-{number}')).exists():
            number += 1
        place(source, target)


def rewrite(path, tip, source, draft, line_of):
    """Write every step of `source` to `draft` in the other format, then read it back and compare."""
    steps, new, before, size = [], ZERO, None, 0
    with source.open('rb') as lines, draft.open('wb') as output:
        last = ZERO
        for last, action, doc, line in entries(lines, tip=tip):
            new, text = line_of(new, action, before, doc)
            output.write(text)
            steps.append((action, hashlib.sha256(encode(doc)).digest()))
            before, size = doc, size + len(line)
        sync(output)
    if last != tip or size != source.stat().st_size:
        path.with_suffix('.checkpoint').unlink(missing_ok=True)
        raise ValueError('Ledger history does not verify. Nothing was converted. Run ledger show.')
    with draft.open('rb') as lines:
        check = [(action, hashlib.sha256(encode(doc)).digest())
                 for _, action, doc, _ in entries(lines, tip=new)]
    if check != steps:
        raise ValueError('The converted ledger differs from the original. Nothing was converted.')
    return new


def convert(path, tip):
    """From whole documents to changes. The rename of `.jsonl` is the moment the new files count."""
    for suffix in DELTA:
        keep(path, suffix)  # Left by a conversion that was interrupted.
    draft = path.with_suffix('.delta-draft')
    new = rewrite(path, tip, path.with_suffix(FULL.log), draft, step)
    place(draft, path.with_suffix(DELTA.log))
    write(path.with_suffix(DELTA.tip), new)
    keep(path, FULL.tip)  # Until the next line `.jsonl` still counts, and a read rebuilds its tip.
    keep(path, FULL.log)
    path.with_suffix(FULL.log).touch()
    path.with_suffix('.checkpoint').unlink(missing_ok=True)
    return new


def downgrade(path, tip):
    """Back to whole documents for older tools. Filling `.jsonl` is the moment it counts."""
    if names(path) is FULL:
        raise ValueError('This ledger already has the older format')
    draft = path.with_suffix('.full-draft')
    new = rewrite(path, tip, path.with_suffix(DELTA.log), draft,
                  lambda last, action, _, doc: seal(last, action, dict(doc=doc)))
    place(draft, path.with_suffix(FULL.log))
    write(path.with_suffix(FULL.tip), new)
    for suffix in DELTA:
        keep(path, suffix)


def append(path, tip, doc, action):
    if names(path) is FULL and not path.with_suffix(FULL.recovery).exists():
        tip = convert(path, tip)
    here = files(path)
    if names(path) is FULL:
        new, line = seal(tip, action, dict(doc=doc))
    else:
        path.with_suffix(FULL.log).touch()
        last, before = ZERO, None
        if here.log.exists():
            with here.log.open('rb') as lines:
                for last, _, before, _ in entries(lines):
                    pass
        if last != tip:
            raise ValueError('Ledger changed since it was read. Nothing was written.')
        new, line = step(tip, action, before, doc)
    with here.log.open('ab') as log:
        log.write(line)
        sync(log)
    write(here.tip, new)
    write(path, doc)
    changed_ledgers[path] = None


def resume(path, raw, tip):
    """(last, doc, offset, SHA-256 so far) of the checked prefix the checkpoint names, else of none.

    The checkpoint only spares checking the same bytes again: it counts when the raw prefix still
    has the recorded digest. A tip inside the prefix must be compared with its own line, so that
    also takes the full check.
    """
    try:
        saved = json.loads(path.with_suffix('.checkpoint').read_bytes())
        size = saved['size']
        seen = hashlib.sha256(memoryview(raw)[:size])
        if seen.hexdigest() == saved['sha256']:
            entry = json.loads(raw[raw.rfind(b'\n', 0, size - 1) + 1:size])
            last = dict(seq=entry['seq'], hash=entry['hash'])
            if (last == dict(seq=saved['seq'], hash=saved['hash'])
                    and (last['seq'] < tip['seq'] or last == tip)):
                return last, entry['doc'], size, seen
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        pass
    return ZERO, None, 0, hashlib.sha256()


def save_checkpoint(path, last, size, seen):
    """Disposable, so not synced and never a reason to fail the read."""
    draft = path.with_suffix('.checkpoint.tmp')
    try:
        draft.write_bytes(encode(dict(last, size=size, sha256=seen.hexdigest())))
        os.replace(draft, path.with_suffix('.checkpoint'))
    except OSError:
        pass


def load(path):
    """Caller holds the lock through any subsequent append."""
    log, anchor, recovery = files(path)
    full = names(path) is FULL
    tip = json.loads(anchor.read_text()) if anchor.exists() else ZERO
    raw = log.read_bytes() if log.exists() else b''
    # Only whole-document journals grow large enough to need a checkpoint.
    last, doc, offset, seen = resume(path, raw, tip) if full else (ZERO, None, 0, hashlib.sha256())
    checked, saved = last['seq'], offset
    lines = raw[offset:].splitlines(keepends=True)
    for last, _, doc, line in entries(lines, last, doc, tip):
        offset += len(line)
        seen.update(line)
        if full and offset - saved >= CHECKPOINT_BYTES:
            save_checkpoint(path, last, offset, seen)
            saved = offset
    if full and offset > saved:
        save_checkpoint(path, last, offset, seen)
    invalid = lines[last['seq'] - checked:]
    if invalid and last == tip and not invalid[0].endswith(b'\n'):
        print(f"Discarding partial line {last['seq'] + 1}", file=sys.stderr)
        with log.open('r+b') as stream:
            stream.truncate(offset)
            sync(stream)
        invalid = []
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
    here = files(path)
    write(here.recovery, pending)
    if all(str(key) in pending['confirmed'] for key in pending['rows']):
        doc['history'].append(dict(action='confirm', recovery=pending))
        write(here.tip, pending['base'])
        append(path, pending['base'], doc, 'confirm')
        here.recovery.unlink()
    else:
        projection(path, doc, pending)
