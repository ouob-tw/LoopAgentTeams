"""A run's output: its tail, the live copy and the bounded file kept for a failure."""

import collections
import hashlib
import os
import shutil
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .common import CLEANUP_DAYS, warn
from .parser import CUT_MARKER, FAILURE_BLOCK_BYTES, FailureBlocks
from .storage import state_dir

TAIL_LINES = 20
TAIL_BYTES = 8192
# A failed run's full output is kept as a file under `failures/` in the state dir (the record
# has its path and sha256). Output past FAILURE_FILE_BYTES keeps the head, every failure block
# (each at most FAILURE_BLOCK_BYTES) and the tail, with a note where it was cut. Files expire
# after the cleanup window (CLEANUP_DAYS), swept whenever a failed run saves its output.
FAILURE_DIR = 'failures'
FAILURE_FILE_BYTES = 1024 * 1024
FAILURE_HEAD_BYTES = 64 * 1024
FAILURE_TAIL_BYTES = 128 * 1024
FAILURE_BLOCK_PREFIX_BYTES = 1024  # a cut failure block keeps at least its first this many bytes
# A failure block is cut to its share of the room, not below this: its first
# FAILURE_BLOCK_PREFIX_BYTES bytes and 512 bytes of its end (where the assertion message is).
FAILURE_BLOCK_MIN_BYTES = 1536
FAILURE_CEILING_BYTES = 2 * 1024 * 1024  # the kept file never passes this (see bound_failure_output)
FAILURE_LINE_BYTES = 4096
FAILURE_SPOOL_BYTES = 32 * 1024 * 1024  # the live copy of a run's output stops growing here
FAILURE_LATE_BYTES = 128 * 1024 # what is kept of the output after that: its last bytes
LIVE_STALE_SECONDS = 24 * 3600          # a live file this old belongs to a run that is gone


class Tail:
    def __init__(self, spool=None):
        self.data = bytearray()
        self.lock = threading.Lock()
        self.last_output = time.monotonic()
        self.spool = spool  # the live output file (spool_open()), or None
        self.spooled = 0
        self.late = bytearray()  # the last FAILURE_LATE_BYTES of the output past the spool cap

    def add(self, chunk):
        with self.lock:
            self.last_output = time.monotonic()
            self.data += chunk
            del self.data[:-TAIL_BYTES]
            if self.spool is not None:
                room = FAILURE_SPOOL_BYTES - self.spooled
                if room > 0:
                    try:
                        self.spool.write(chunk[:room])
                        self.spool.flush()
                    except OSError:
                        self.spool = None
                if len(chunk) > room:
                    self.late += chunk[max(room, 0):]
                    del self.late[:-FAILURE_LATE_BYTES]
                self.spooled += len(chunk)

    def text(self):
        with self.lock:
            lines = self.data.decode(errors='replace').splitlines()
        return '\n'.join(lines[-TAIL_LINES:])


def sweep_failure_files(directory, now=None):
    now = time.time() if now is None else now
    try:
        entries = list(directory.iterdir())
    except OSError:
        return
    for path in entries:
        limit = LIVE_STALE_SECONDS if path.name.startswith('live-') else CLEANUP_DAYS * 86400
        try:
            if now - path.stat().st_mtime > limit:
                path.unlink()
        except OSError:
            pass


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


def spool_open():
    directory = state_dir() / FAILURE_DIR
    try:
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f'live-{os.getpid()}-{uuid.uuid4().hex[:8]}.log'
        return path, open(path, 'wb')
    except OSError:
        return None, None


def cut_line(raw, limit=None):
    limit = FAILURE_LINE_BYTES if limit is None else limit
    cut = len(raw) > limit
    text = raw[:limit].decode(errors='replace').rstrip('\r\n')
    return text + ' [... line cut ...]' if cut else text


def bound_failure_output(source, target, cap=None):
    """Copy the output file `source` to `target`, within about cap bytes: whole when it fits,
    else its head, every failure block and its tail, with a note where lines were left out
    (a line over FAILURE_LINE_BYTES is cut). True when anything was cut."""
    cap = FAILURE_FILE_BYTES if cap is None else cap
    if source.stat().st_size <= cap:
        shutil.copyfile(source, target)
        return False
    head, head_size = [], 0
    tail, tail_size = collections.deque(), 0
    blocks, total = FailureBlocks(), 0
    with open(source, 'rb') as stream:
        for number, raw in enumerate(stream, 1):
            # Failure blocks see lines up to a whole block's size, so a block under the limit
            # stays whole around a long line; the head and tail get the shorter cut.
            full = cut_line(raw, FAILURE_BLOCK_BYTES)
            line = full if len(raw) <= FAILURE_LINE_BYTES else cut_line(raw)
            size = len(line.encode()) + 1
            total = number
            blocks.feed(number, full)
            if head_size < FAILURE_HEAD_BYTES:
                head.append((number, line))
                head_size += size
                continue
            tail.append((number, line, size))
            tail_size += size
            while tail and tail_size > FAILURE_TAIL_BYTES:
                tail_size -= tail.popleft()[2]
    found = blocks.finish()
    out = list(head)
    last = head[-1][0] if head else 0
    budget = max(0, cap - head_size - tail_size)
    tail_first = tail[0][0] if tail else total + 1
    todo = []
    for first, lines, cut, end in found:
        if end <= last or first >= tail_first:
            continue  # inside the head or the tail already
        todo.append((first, lines, cut, end))

    def take(lines, share):
        if sum(len(x.encode()) + 1 for x in lines) <= share:
            return lines, False
        # The head is exactly the block's first `limit` bytes (the last line may be cut).
        limit = min(max(FAILURE_BLOCK_PREFIX_BYTES, share // 4), share * 2 // 3)
        head, size = [], 0
        for line in lines:
            raw = line.encode()
            if size + len(raw) + 1 > limit:
                if limit - size > 0:
                    head.append(raw[:limit - size].decode(errors='ignore'))
                break
            head.append(line)
            size += len(raw) + 1
        room = share - sum(len(x.encode()) + 1 for x in head) - len(CUT_MARKER) - 1
        tail, size = [], 0
        for line in reversed(lines[len(head):]):
            size += len(line.encode()) + 1
            if size > room:
                if not tail and room > 0:  # the last line alone is over: cut itself
                    tail.append(line.encode()[-room:].decode(errors='ignore'))
                break
            tail.append(line)
        return head + [CUT_MARKER] + tail[::-1], True

    # Every collected failure block stays. The first one is kept whole up to
    # FAILURE_BLOCK_BYTES; the others share the room that is left equally (a short block
    # gives its unused part back), each at least FAILURE_BLOCK_MIN_BYTES, so the file never
    # passes FAILURE_CEILING_BYTES.
    kept = 0
    left = budget
    for index, (first, lines, cut, end) in enumerate(todo):
        if first <= last:  # the head already holds the start of this block
            if cut:  # its middle is gone: keep from the cut on
                lines = lines[lines.index(CUT_MARKER):]
            else:
                lines = lines[last + 1 - first:]
            first = last + 1
            if not lines:
                continue
        if end >= tail_first:  # the tail already holds the end of this block
            lines = (lines[:lines.index(CUT_MARKER) + 1] if cut
                     else lines[:max(0, tail_first - first)])
            if not lines:
                continue
        if index == 0:
            share = FAILURE_BLOCK_BYTES
        else:
            share = min(FAILURE_BLOCK_BYTES, max(FAILURE_BLOCK_MIN_BYTES, left // (len(todo) - index)))
        taken, _ = take(lines, share)
        left -= sum(len(x.encode()) + 1 for x in taken)
        kept += 1
        if first > last + 1:
            out.append((None, f'[... lines {last + 1}-{first - 1} left out ...]'))
        out.extend((None, x) for x in taken)
        last = max(last, min(end, tail_first - 1))
    if tail_first > last + 1:
        out.append((None, f'[... lines {last + 1}-{tail_first - 1} left out ...]'))
    out.extend((n, x) for n, x, _ in tail)
    note = (f'[TRUNCATED: the run printed {total} lines, over the {cap} byte limit of this file. '
            f'Kept: the first lines, {kept} failure block(s)'
            + (f' ({blocks.dropped} more were not collected)' if blocks.dropped else '')
            + ' and the last lines; left-out stretches are marked.]')
    with open(target, 'w', encoding='utf-8') as sink:
        sink.write(note + '\n')
        for _, line in out:
            sink.write(line + '\n')
    return True


def close_spool(tail):
    with tail.lock:
        if tail.spool:
            try:
                tail.spool.close()
            except OSError:
                pass
            tail.spool = None
        tail.spooled = max(tail.spooled, 0)


def keep_failure_output(tail, spool_path, note=None):
    close_spool(tail)
    if spool_path is None:
        return None
    directory = state_dir() / FAILURE_DIR
    try:
        sweep_failure_files(directory)
        target = directory / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ-')
                              + uuid.uuid4().hex[:8] + '.log')
        truncated = bound_failure_output(spool_path, target)
        if tail.spooled > FAILURE_SPOOL_BYTES:
            # Capture stopped at the cap: say so on the first line, then the real end of the run.
            header = (f'[CAPTURE STOPPED at {FAILURE_SPOOL_BYTES} bytes of output ({tail.spooled} '
                      'were printed): failure blocks after that point were not examined or '
                      f'kept; the last {len(tail.late)} bytes of the run follow the marker at '
                      'the end of this file]\n')
            body = target.read_bytes()
            late = bytes(tail.late)
            while late and 0x80 <= late[0] <= 0xBF:  # the buffer may start inside a character
                late = late[1:]
            target.write_bytes(header.encode() + body + (
                f'\n[... output from {FAILURE_SPOOL_BYTES} bytes on is not here, except its '
                'last bytes: ...]\n').encode() + late + b'\n')
            truncated = True
        if note:
            target.write_bytes(note.encode() + target.read_bytes())
        data = target.read_bytes()
        return {'path': str(target), 'sha256': hashlib.sha256(data).hexdigest(),
                'bytes': len(data), 'truncated': truncated}
    except OSError as exc:
        warn(f'the failed run\'s output could not be kept: {exc}')
        return None
    finally:
        spool_path.unlink(missing_ok=True)


def drop_spool(tail, spool_path):
    if tail is not None:
        close_spool(tail)
    if spool_path is not None:
        spool_path.unlink(missing_ok=True)


def pump(stream, out, tail, scan=None, key=None, env=None):
    fd = stream.fileno()
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            return
        tail.add(chunk)
        if env:
            env.add(key, chunk)
        if scan:
            scan.add(key, chunk)
        out.write(chunk)
        out.flush()


def output_pumps(child, tail, scan, env_scan):
    return [threading.Thread(target=pump, args=(stream, out, tail, scan, key, env_scan), daemon=True)
            for key, stream, out in (('out', child.stdout, sys.stdout.buffer), ('err', child.stderr, sys.stderr.buffer))]


RELAY_LOCK = threading.Lock()


class LinePrefix:
    """Chunks of two streams written to out line by line, each line with prefix."""

    def __init__(self, out, prefix):
        self.out, self.prefix, self.partial = out, prefix, {}

    def add(self, key, chunk):
        *lines, self.partial[key] = (self.partial.get(key, b'') + chunk).split(b'\n')
        with RELAY_LOCK:
            for line in lines:
                self.out.write(self.prefix + line + b'\n')
            self.out.flush()

    def finish(self):
        for key, rest in self.partial.items():
            if rest:
                self.add(key, b'\n')


def relay_lines(stream, out, prefix):
    for line in iter(stream.readline, b''):
        with RELAY_LOCK:
            out.write(prefix + line + (b'' if line.endswith(b'\n') else b'\n'))
            out.flush()


def failure_text(output):
    path = output.get('path')
    gone = '' if path and Path(path).is_file() else ' EXPIRED (file removed)'
    cut = ', truncated' if output.get('truncated') else ''
    return f"{path} ({output.get('bytes')} bytes{cut}, sha256 {output.get('sha256')}){gone}"
