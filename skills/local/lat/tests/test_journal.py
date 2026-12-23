"""Verified-prefix checkpoint of whole-document journals: faster reads, same verdicts."""
import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path[:0] = [str(SCRIPTS), str(Path(__file__).resolve().parent)]
import _journal
from old_journals import lat as old  # Writes whole-document lines, as before #1053.

ENTRIES = 8


class Killed(BaseException):
    """Stands in for the board ending a read at its time limit."""


class Checkpoint(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'live/sid-r1.json'
        self.log = self.path.with_suffix('.jsonl')
        self.tip = self.path.with_suffix('.tip')
        self.checkpoint = self.path.with_suffix('.checkpoint')
        self.doc = dict(orchestrator='orch', items=[], history=[], note='總表\u2028')
        with _journal.locked(self.path):
            old.append(self.path, _journal.ZERO, self.doc, 'activate')
        self.grow(ENTRIES - 1)

    def grow(self, count):
        for _ in range(count):
            with _journal.locked(self.path):
                tip, doc, pending = _journal.load(self.path)
                self.assertIsNone(pending)
                doc['items'].append(dict(id=len(doc['items']) + 1, status='assigned', text='列'))
                old.append(self.path, tip, doc, 'add')

    def read(self, path=None):
        """(result, lines whose digest was checked)."""
        path = path or self.path
        with patch.object(_journal, 'digest', wraps=_journal.digest) as digest, _journal.locked(path):
            return _journal.load(path), digest.call_count

    def outcome(self, path):
        """All a caller or the next read can see, except the checkpoint itself."""
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            try:
                result = self.read(path)[0]
            except Exception as error:
                result = type(error).__name__, str(error)

        def steady(text):
            return re.sub(r'(\.discarded-)\w+', r'\1X', text.replace(str(path.parent), ''))
        files = sorted((steady(p.name), p.read_bytes()) for p in path.parent.iterdir()
                       if p.suffix != '.checkpoint')
        return steady(repr(result)), steady(stderr.getvalue()), files

    def same_with_and_without_checkpoint(self, change):
        """Two reads after `change`, once with the live checkpoint and once without any."""
        seen = []
        for name in ('with', 'without'):
            copy = self.root / name
            if copy.exists():
                shutil.rmtree(copy)
            shutil.copytree(self.path.parent, copy)
            path = copy / self.path.name
            if name == 'without':
                path.with_suffix('.checkpoint').unlink()
            change(path)
            seen.append([self.outcome(path), self.outcome(path)])
        self.assertEqual(*seen)
        return seen[0][0]

    def test_a_read_checks_only_lines_after_the_checkpoint(self):
        first, _ = self.read()
        again, checked = self.read()
        self.assertEqual(again, first)
        self.assertEqual(checked, 0)
        self.grow(2)
        (tip, doc, pending), checked = self.read()
        self.assertEqual((tip['seq'], len(doc['items']), pending), (ENTRIES + 2, ENTRIES + 1, None))
        self.assertEqual(checked, 1)

    def test_a_writer_leaves_a_checkpoint_for_the_next_read(self):
        self.checkpoint.unlink()
        self.grow(1)
        self.assertEqual(self.read()[1], 1)

    def test_reads_killed_midway_still_reach_a_checkpoint(self):
        self.checkpoint.unlink()
        original, reads = _journal.digest, 0
        with patch.object(_journal, 'CHECKPOINT_BYTES', 1):
            while True:
                reads += 1
                self.assertLess(reads, ENTRIES + 2, 'killed reads make no progress')
                calls = iter(range(3))

                def limited(entry):
                    if next(calls, None) is None:
                        raise Killed
                    return original(entry)
                try:
                    with patch.object(_journal, 'digest', limited), _journal.locked(self.path):
                        tip, doc, pending = _journal.load(self.path)
                    break
                except Killed:
                    pass
        self.assertGreater(reads, 1)
        self.assertEqual((tip['seq'], len(doc['items']), pending), (ENTRIES, ENTRIES - 1, None))

    def test_changed_or_cut_history_gives_the_same_verdict(self):
        self.read()
        lines = self.log.read_bytes().splitlines(keepends=True)

        def put(new):
            return lambda path: path.with_suffix('.jsonl').write_bytes(b''.join(new))
        for n, line in enumerate(lines):
            flipped = line.replace(b'orch', b'orcH', 1)
            self.assertNotEqual(flipped, line)
            for name, new in dict(
                    changed=[*lines[:n], flipped, *lines[n + 1:]],
                    removed=[*lines[:n], *lines[n + 1:]],
                    cut=lines[:n],
                    cut_inside=[*lines[:n], line[:-9]],
                    no_newline=[*lines[:n], line[:-1]]).items():
                with self.subTest(name, line=n + 1):
                    result, _, files = self.same_with_and_without_checkpoint(put(new))
                    self.assertIn('.recovery', ' '.join(name for name, _ in files), result)
        with self.subTest('same size and time'):
            stat = self.log.stat()

            def quiet(path):
                put([lines[0].replace(b'orch', b'orcH', 1), *lines[1:]])(path)
                os.utime(path.with_suffix('.jsonl'), ns=(stat.st_atime_ns, stat.st_mtime_ns))
            self.assertIn("'rows'", self.same_with_and_without_checkpoint(quiet)[0])

    def test_partial_append_is_dropped_the_same_way(self):
        self.read()
        whole = self.log.read_bytes()

        def cut(path):
            with path.with_suffix('.jsonl').open('ab') as log:
                log.write(b'{"action":"add"')
        _, stderr, files = self.same_with_and_without_checkpoint(cut)
        self.assertEqual(stderr, f'Discarding partial line {ENTRIES + 1}\n')
        self.assertIn(('sid-r1.jsonl', whole), files)

    def test_tip_that_disagrees_gives_the_same_verdict(self):
        self.read()
        lines = [json.loads(line) for line in self.log.read_bytes().splitlines()]
        tips = {f'{name} {seq}': dict(seq=seq, hash=value)
                for seq in range(1, ENTRIES + 3)
                for name, value in (('wrong', 'f' * 64), ('right', lines[min(seq, ENTRIES) - 1]['hash']))}
        for name, tip in tips.items():
            with self.subTest(name):
                self.same_with_and_without_checkpoint(
                    lambda path: path.with_suffix('.tip').write_text(json.dumps(tip)))
        with self.subTest('missing'):
            self.same_with_and_without_checkpoint(lambda path: path.with_suffix('.tip').unlink())
        with self.subTest('unreadable'):
            self.same_with_and_without_checkpoint(lambda path: path.with_suffix('.tip').write_text('{'))

    def test_recovery_reads_and_confirms_the_same_way(self):
        self.read()
        lines = self.log.read_bytes().splitlines(keepends=True)

        def confirmed(path):
            path.with_suffix('.jsonl').write_bytes(b''.join(lines[:-2]))
            with contextlib.redirect_stderr(io.StringIO()):
                (tip, doc, pending), _ = self.read(path)
                self.assertEqual(self.read(path)[0], (tip, doc, pending))
                for row in list(pending['rows']):
                    with _journal.locked(path):
                        _, doc, pending = _journal.load(path)
                        _journal.confirm(path, doc, pending, row, 'checked', 'orch')
        result, _, files = self.same_with_and_without_checkpoint(confirmed)
        self.assertTrue(result.endswith('None)'), result)
        self.assertNotIn('sid-r1.recovery', dict(files))

    def test_unusable_checkpoint_falls_back_to_the_whole_history(self):
        expected, _ = self.read()
        good = json.loads(self.checkpoint.read_text())
        bad = {'empty': '', 'cut': self.checkpoint.read_text()[:20], 'list': '[]', 'null': 'null',
               'binary': b'\xff\xfe', 'nested': '[' * 100_000, 'no fields': '{}'}
        for key in good:
            for value in (None, 'x', -1, 0, 1, 1.5, True, 10 ** 30, [], {}):
                bad[f'{key}={value!r}'[:40]] = json.dumps(dict(good, **{key: value}))
        for name, content in bad.items():
            with self.subTest(name):
                self.checkpoint.write_bytes(content if isinstance(content, bytes) else content.encode())
                result, checked = self.read()
                self.assertEqual((result, checked), (expected, ENTRIES))
                self.assertEqual(self.read()[1], 0, 'the next read has a good one again')
        with self.subTest('missing'):
            self.checkpoint.unlink()
            self.assertEqual(self.read(), (expected, ENTRIES))
        with self.subTest('of another history'):
            other = self.root / 'other/sid-r1.json'
            with _journal.locked(other):
                old.append(other, _journal.ZERO, dict(self.doc, note='別份'), 'activate')
                _journal.load(other)
            shutil.copy(other.with_suffix('.checkpoint'), self.checkpoint)
            self.assertEqual(self.read(), (expected, ENTRIES))
        with self.subTest('cannot be read or replaced'):
            self.checkpoint.unlink()
            self.checkpoint.mkdir()
            self.assertEqual(self.read(), (expected, ENTRIES))


if __name__ == '__main__':
    unittest.main()
