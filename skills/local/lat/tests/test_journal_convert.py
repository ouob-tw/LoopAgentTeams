"""Ledgers that store changes: conversion, the way back, damage, interruption and older tools."""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / 'scripts'
sys.path[:0] = [str(SCRIPTS), str(HERE)]
import _journal
from old_journals import lat, lat2

OLD = dict(lat=lat, lat2=lat2)  # `_journal.py` as installed before #1053, unchanged


def row(number, **fields):
    return dict(id=number, status='assigned', history=[], evidence={}, text='列\u2028\r', **fields)


def documents():
    """What each write leaves: added and changed rows, new, gone and retyped keys, a shorter list."""
    doc = dict(orchestrator='orch', items=[], history=[], reviews=[], updated_at='0', zeta=1)
    yield copy.deepcopy(doc)
    for edit in (lambda d: d['items'].append(row(1)),
                 lambda d: d['items'].extend([row(2), row(3)]),
                 lambda d: d['items'][0].update(status='done', evidence=dict(file=['a'])),
                 lambda d: (d['reviews'].append(dict(row=1, clean=True)), d.update(brand_new=dict(b=1, a=[]))),
                 lambda d: (d.pop('zeta'), d['items'][1].update(tiny=1)),
                 lambda d: d['items'][1].update(tiny=True),
                 lambda d: d['reviews'].clear(),
                 lambda d: d['items'][2].update(status='in_progress')):
        edit(doc)
        doc['updated_at'] += '0'
        yield copy.deepcopy(doc)


DOCS = list(documents())


def build(path, tool, docs=DOCS):
    tip = tool.ZERO
    for number, doc in enumerate(docs):
        with tool.locked(path):
            if number:
                tip = tool.load(path)[0]
            tool.append(path, tip, copy.deepcopy(doc), f'step-{number}')


def read(path, tool=_journal):
    with tool.locked(path):
        return tool.load(path)


def contents(folder):
    return {p.name: p.read_bytes() for p in folder.iterdir()}


def steps(path):
    """The documents of the format that counts, each as canonical bytes."""
    with _journal.files(path).log.open('rb') as lines:
        found = list(_journal.entries(lines))
    size = sum(len(line) for *_, line in found)
    assert size == _journal.files(path).log.stat().st_size, 'unverified lines'
    return [_journal.encode(doc) for _, _, doc, _ in found]


EXPECTED = [_journal.encode(doc) for doc in DOCS]


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'live/sid-r1.json'
        # The end of a process loses nothing the kernel already has, so waiting for the disk adds only time.
        quick = patch.object(os, 'fsync', lambda _: None)
        quick.start()
        self.addCleanup(quick.stop)

    def write(self, path=None, tool=_journal, number=9):
        path = path or self.path
        with tool.locked(path):
            tip, doc, pending = tool.load(path)
            self.assertIsNone(pending)
            doc['items'].append(row(number))
            tool.append(path, tip, doc, 'add')
            return _journal.encode(doc)


class Conversion(Case):
    def test_reads_leave_an_old_ledger_and_the_next_write_converts_it(self):
        for name, tool in OLD.items():
            with self.subTest(name):
                path = self.root / name / 'sid-r1.json'
                build(path, tool)
                original = path.with_suffix('.jsonl').read_bytes()
                self.assertEqual(_journal.encode(read(path)[1]), EXPECTED[-1])
                snapshot = path.read_bytes()
                self.assertEqual(path.with_suffix('.jsonl').read_bytes(), original)
                self.assertFalse(path.with_suffix('.delta').exists())
                with _journal.locked(path):
                    _journal.convert(path, _journal.load(path)[0])
                read(path)
                self.assertEqual(path.read_bytes(), snapshot, 'ledger show prints this file')
                last = self.write(path)
                self.assertEqual(steps(path), [*EXPECTED, last])
                self.assertEqual(path.with_suffix('.jsonl-kept-1').read_bytes(), original)
                self.assertEqual(path.with_suffix('.jsonl').read_bytes(), b'')

    def test_downgrade_restores_the_original_bytes_for_older_tools(self):
        for name, tool in OLD.items():
            with self.subTest(name):
                path, twin = (self.root / f'{name}{n}/sid-r1.json' for n in 'ab')
                build(path, _journal)
                build(twin, tool)
                with _journal.locked(path):
                    _journal.downgrade(path, _journal.load(path)[0])
                for suffix in ('.jsonl', '.tip'):
                    self.assertEqual(path.with_suffix(suffix).read_bytes(), twin.with_suffix(suffix).read_bytes())
                self.assertEqual(read(path, tool), read(twin, tool))
                last = self.write(path, tool)
                self.assertEqual(_journal.encode(read(path, tool)[1]), last)
                with _journal.locked(path), self.assertRaisesRegex(ValueError, 'already'):
                    _journal.downgrade(path, _journal.load(path)[0])
                again = self.write(path, number=10)
                self.assertEqual(steps(path), [*EXPECTED, last, again])

    def test_any_change_is_rebuilt_exactly(self):
        pick = random.Random(1053)

        def value(depth=0):
            kinds = [None, True, False, 0, 1, 1.0, -0.0, '', 'é\u2028']
            if depth < 3 and pick.random() < .6:
                many = [value(depth + 1) for _ in range(pick.randrange(4))]
                return many if pick.random() < .5 else dict(zip('abcd', many))
            return pick.choice(kinds)
        for _ in range(3000):
            before, after = ({key: value() for key in pick.sample('stuvw', 4)} for _ in range(2))
            whole = _journal.encode(before)
            _, line = _journal.step(_journal.ZERO, 'x', before, after)
            rebuilt = _journal.apply(before, json.loads(line)['change'])
            self.assertEqual(_journal.encode(rebuilt), _journal.encode(after))
            self.assertEqual(_journal.encode(before), whole, 'the earlier document stays as it was')

    def test_a_ledger_in_recovery_is_converted_only_after_the_last_confirmation(self):
        build(self.path, lat)
        log = self.path.with_suffix('.jsonl')
        log.write_bytes(b''.join(log.read_bytes().splitlines(keepends=True)[:-2]))
        rows = read(self.path)[2]['rows']
        self.assertGreater(len(rows), 1)
        for number in rows:
            self.assertTrue(self.path.with_suffix('.recovery').exists())
            with _journal.locked(self.path):
                _, doc, pending = _journal.load(self.path)
                _journal.confirm(self.path, doc, pending, number, 'checked', 'orch')
            self.assertFalse(self.path.with_suffix('.delta').exists())
        doc = read(self.path, lat)[1]
        self.assertEqual(doc['history'][-1]['action'], 'confirm')
        last = self.write()
        self.assertEqual(steps(self.path)[-2:], [_journal.encode(doc), last])

    def test_history_that_does_not_verify_is_not_converted(self):
        build(self.path, lat)
        tip = read(self.path)[0]
        log = self.path.with_suffix('.jsonl')
        log.write_bytes(log.read_bytes().replace(b'orch', b'orcH', 1))
        before = contents(self.path.parent)
        with _journal.locked(self.path), self.assertRaisesRegex(ValueError, 'does not verify'):
            _journal.append(self.path, tip, DOCS[0], 'add')
        after = contents(self.path.parent)
        self.assertLessEqual({k: v for k, v in before.items() if k != 'sid-r1.checkpoint'}.items(), after.items())
        self.assertTrue(read(self.path)[2]['rows'], 'the next read enters recovery')


def masked(text):
    """Line hashes differ between the formats; a recovery record names one."""
    return re.sub(rb'"[0-9a-f]{64}"', b'"HASH"', text)


class SameVerdicts(Case):
    """The frozen tool on whole documents says what this version must say on changes."""

    def outcome(self, path, tool):
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            try:
                tip, doc, pending = read(path, tool)
                pending = pending and dict(pending, base=pending['base']['seq'])
                result = tip['seq'], doc and masked(tool.encode(doc)), pending
            except Exception as error:
                result = type(error).__name__, str(error).replace(str(path), '')
        text = re.sub(r'\S*(\.discarded-)\w+ (line \d+:).*', r'\1 \2', errors.getvalue())
        kept = masked(path.read_bytes()) if path.exists() else None
        return result, text, kept

    def confirm(self, path, tool):
        """Confirm every row in turn, then write once more."""
        seen = []
        for number in read(path, tool)[2]['rows']:
            with tool.locked(path):
                _, doc, pending = tool.load(path)
                tool.confirm(path, doc, pending, number, 'checked', 'orch')
            seen.append(self.outcome(path, tool)[0])
        return seen, masked(self.write(path, tool))

    def same(self, damage):
        results = []
        for name, tool, files in (('old', lat, _journal.FULL), ('new', _journal, _journal.DELTA)):
            folder = self.root / name
            shutil.rmtree(folder, ignore_errors=True)
            path = folder / 'sid-r1.json'
            build(path, tool)
            damage(path, *map(path.with_suffix, files))
            found = [self.outcome(path, tool), self.outcome(path, tool)]
            if isinstance(found[1][0][0], int) and found[1][0][1] and found[1][0][2]:
                found.append(self.confirm(path, tool))
            results.append(found)
        self.assertEqual(*results)
        return results[0]

    def test_damaged_history(self):
        recovering = 0
        for n in range(len(DOCS)):
            def change(lines):
                self.assertIn(b'step-', lines[n])
                return [*lines[:n], lines[n].replace(b'step-', b'stEp-', 1), *lines[n + 1:]]
            for name, edit in dict(changed=change, removed=lambda lines: lines[:n] + lines[n + 1:],
                                   repeated=lambda lines: lines[:n + 1] + lines[n:],
                                   cut=lambda lines: lines[:n], cut_inside=lambda lines: [*lines[:n], lines[n][:-9]],
                                   no_newline=lambda lines: [*lines[:n], lines[n][:-1]]).items():
                with self.subTest(name, line=n + 1):
                    found = self.same(lambda path, log, tip, recovery: log.write_bytes(
                        b''.join(edit(log.read_bytes().splitlines(keepends=True)))))
                    recovering += bool(found[0][0][2])
        self.assertGreater(recovering, 40)

    def test_interrupted_append(self):
        def torn(path, log, tip, recovery):
            with log.open('ab') as stream:
                stream.write(b'{"action":"add"')
        self.assertEqual(self.same(torn)[0][1], f'Discarding partial line {len(DOCS) + 1}\n')

    def test_tip_that_disagrees(self):
        for seq in range(1, len(DOCS) + 3):
            for right in (True, False):
                with self.subTest(seq=seq, right=right):
                    def damage(path, log, tip, recovery):
                        hashes = [json.loads(line)['hash'] for line in log.read_bytes().splitlines()]
                        value = hashes[min(seq, len(hashes)) - 1] if right else 'f' * 64
                        tip.write_text(json.dumps(dict(seq=seq, hash=value)))
                    self.same(damage)
        self.same(lambda path, log, tip, recovery: tip.unlink())
        self.same(lambda path, log, tip, recovery: tip.write_text('{'))

    def test_files_that_are_gone(self):
        self.same(lambda path, log, tip, recovery: log.unlink())
        self.same(lambda path, log, tip, recovery: path.unlink())
        self.same(lambda path, log, tip, recovery: (log.unlink(), tip.unlink()))


def killed_at(moment, action):
    """Run `action` in a child that ends, without any cleanup, before the given line of the code that
    writes files. True when it was still running then."""
    child = os.fork()
    if not child:
        left = moment
        writing = {'append', 'convert', 'downgrade', 'rewrite', 'keep', 'place', 'write', 'sync', 'confirm'}

        def trace(frame, event, _):
            nonlocal left
            if frame.f_code.co_name not in writing or not frame.f_code.co_filename.startswith(str(SCRIPTS)):
                return None
            if event == 'line':
                if not left:
                    os._exit(9)
                left -= 1
            return trace
        try:
            sys.settrace(trace)
            action()
        except BaseException:
            os._exit(1)
        os._exit(0)
    code = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
    if code not in (0, 9):
        raise AssertionError(f'the child failed at moment {moment}')
    return code == 9


class Interrupted(Case):
    def at_every_moment(self, tool, action, states):
        """After a kill at any moment, every reader and writer still sees one whole history."""
        build(self.path, tool)
        moment, seen = 0, set()
        running = True
        while running:
            work = self.root / 'work'
            shutil.rmtree(work, ignore_errors=True)
            shutil.copytree(self.path.parent, work)
            path = work / self.path.name
            running = killed_at(moment, lambda: action(path))
            with self.subTest(moment=moment):
                found = steps(path)
                self.assertIn(found, states)
                seen.add((_journal.names(path), len(found)))
                for name, old in OLD.items():
                    twin = self.root / 'twin'
                    shutil.rmtree(twin, ignore_errors=True)
                    shutil.copytree(work, twin)
                    self.check_older_tool(twin / path.name, old, found)
                tip, doc, pending = read(path)
                self.assertEqual((tip['seq'], pending, _journal.encode(doc)), (len(found), None, found[-1]))
                last = self.write(path, number=77)
                self.assertEqual(steps(path), [*found, last])
            moment += 1
        self.assertGreater(moment, 30)
        return seen

    def check_older_tool(self, path, old, found):
        before = contents(path.parent)
        try:
            doc = read(path, old)[1]
        except ValueError as error:
            self.assertIn('No ledger history', str(error))
            self.assertEqual(contents(path.parent), before)
            self.assertIs(_journal.names(path), _journal.DELTA)
            return
        self.assertIs(_journal.names(path), _journal.FULL)
        self.assertEqual(old.encode(doc), found[-1])
        both = [self.write(path, old, 55), self.write(path, number=56)]
        self.assertEqual(steps(path), [*found, *both], 'an old writer between the kill and the conversion')

    def test_first_write_to_an_old_ledger(self):
        def write(path):
            with _journal.locked(path):
                tip, doc, _ = _journal.load(path)
                doc['items'].append(row(9))
                _journal.append(path, tip, doc, 'add')
        after = copy.deepcopy(DOCS[-1])
        after['items'].append(row(9))
        whole = [*EXPECTED, _journal.encode(after)]
        seen = self.at_every_moment(lat, write, (EXPECTED, whole))
        count = len(EXPECTED)
        self.assertEqual(seen, {(_journal.FULL, count), (_journal.DELTA, count), (_journal.DELTA, count + 1)})

    def test_downgrade(self):
        def downgrade(path):
            with _journal.locked(path):
                _journal.downgrade(path, _journal.load(path)[0])
        seen = self.at_every_moment(_journal, downgrade, (EXPECTED,))
        self.assertEqual({kind for kind, _ in seen}, {_journal.FULL, _journal.DELTA})

    def test_last_confirmation(self):
        for name, tool in dict(old=lat, new=_journal).items():
            build(self.path, tool)
            log = _journal.files(self.path).log
            log.write_bytes(b''.join(log.read_bytes().splitlines(keepends=True)[:2]))
            self.path.unlink()  # So only the one row that survived is listed.
            self.assertEqual(read(self.path)[2]['rows'], [1])

            def confirm(path):
                with _journal.locked(path):
                    _, doc, pending = _journal.load(path)
                    if pending:
                        _journal.confirm(path, doc, pending, 1, 'checked', 'orch')
            moment, running = 0, True
            while running:
                path = self.root / 'work' / self.path.name
                shutil.rmtree(path.parent, ignore_errors=True)
                shutil.copytree(self.path.parent, path.parent)
                running = killed_at(moment, lambda: confirm(path))
                with self.subTest(name, moment=moment):
                    confirm(path)
                    tip, doc, pending = read(path)
                    self.assertEqual((tip['seq'], pending, len(doc['history'])), (3, None, 1))
                    self.assertEqual(steps(path), [*EXPECTED[:2], _journal.encode(doc)])
                moment += 1
            self.assertGreater(moment, 20)
            shutil.rmtree(self.path.parent)


WORKER = '''
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import _journal
path, name = Path(sys.argv[2]), sys.argv[3]
for number in range(int(sys.argv[4])):
    with _journal.locked(path):
        try:
            tip, doc, pending = _journal.load(path)
        except ValueError as error:
            assert 'No ledger history' in str(error), error
            print('refused')
            continue
        assert pending is None, pending
        if name != 'reader':
            doc['items'].append(dict(id=f'{name}-{number}'))
            _journal.append(path, tip, doc, 'add')
            print(f'{name}-{number}', flush=True)
'''


def older_scripts(root):
    """Folders with older tools: this version's scripts around the frozen `_journal.py`, or, with
    LAT_OLD_TOOLS set, the real installed skills copied under that folder."""
    real = os.environ.get('LAT_OLD_TOOLS')
    for name in OLD:
        folder = root / f'tools-{name}'
        shutil.copytree(Path(real) / name if real else HERE.parent, folder,
                        ignore=shutil.ignore_patterns('__pycache__', 'tests'))
        if not real:
            shutil.copy(HERE / f'old_journals/{name}.py', folder / 'scripts/_journal.py')
        yield name, folder


class OlderTools(Case):
    def test_old_and_new_programs_share_one_ledger(self):
        for name, folder in older_scripts(self.root):
            with self.subTest(name):
                path = self.root / name / 'sid-r1.json'
                build(path, OLD[name])
                started = [subprocess.Popen(
                    [sys.executable, '-c', WORKER, str(scripts), str(path), who, '15'],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    for who, scripts in (('old1', folder / 'scripts'), ('old2', folder / 'scripts'),
                                         ('new1', SCRIPTS), ('new2', SCRIPTS),
                                         ('reader', folder / 'scripts'), ('reader', SCRIPTS))]
                landed = []
                for worker in started:
                    out, err = worker.communicate(timeout=60)
                    self.assertEqual(worker.returncode, 0, err)
                    landed += [line for line in out.splitlines() if line != 'refused']
                self.assertGreaterEqual(len(landed), 30)
                added = [r['id'] for r in read(path)[1]['items'][3:]]
                self.assertCountEqual(added, landed)
                self.assertEqual(len(steps(path)), len(DOCS) + len(landed))
                self.assertEqual(list(path.parent.glob('*.discarded-*')), [])

    def test_commands_refuse_a_converted_ledger_and_change_no_file(self):
        for name, folder in older_scripts(self.root):
            with self.subTest(name):
                home = self.root / f'home-{name}'
                home.mkdir()
                env = dict(HOME=str(home), XDG_STATE_HOME=str(home), XDG_CONFIG_HOME=str(home), CODEX_THREAD_ID='sid',
                           PATH=os.defpath, HCOM_INSTANCE_NAME='orch')

                def run(tools, *args, fail=False):
                    done = subprocess.run([sys.executable, *map(str, (tools / args[0], *args[1:]))], env=env,
                                          cwd=home, input='', capture_output=True, text=True, timeout=60)
                    self.assertEqual(done.returncode != 0, fail, (args, done.stdout, done.stderr))
                    return done.stderr if fail else done.stdout
                entry, now = 'scripts/lat.py', HERE.parent
                run(folder, entry, 'session', 'activate')
                run(folder, entry, 'ledger', 'add', '--ticket=1', '--stage=other')
                path = home / '.lat/v2/ledgers/sid-r1.json'
                self.assertTrue(path.with_suffix('.jsonl').read_bytes())
                run(now, entry, 'ledger', 'start', '1')
                self.assertEqual(path.with_suffix('.jsonl').read_bytes(), b'')
                before = contents(path.parent)
                board = ('herdr-panel/lat_panel.py', 'board', 'ledger', f'--workspace={home}', '--session-id=sid',
                         '--seconds=7.5')
                for args in (('show',), ('check',), ('add', '--ticket=2', '--stage=other'),
                             ('problem', '--row=1', '--finding=乙:x'), ('confirm', '1', '--reason=x')):
                    self.assertIn('No ledger history', run(folder, entry, 'ledger', *args, fail=True))
                # An older board helper shows this reason in place of the ledger.
                self.assertIn('No ledger history', run(folder, 'herdr-panel/ledger_view.py', path, 'v2', fail=True))
                run(folder, entry, 'session', 'activate')  # Already active: it opens no ledger.
                run(folder, entry, 'session', 'deactivate', fail=True)
                probe = ("import sys, pathlib; sys.path.insert(0, sys.argv[1]); import lat_ledger; "
                         "lat_ledger.current = lambda *_: None; lat_ledger.activate(pathlib.Path(sys.argv[2]), 'sid', 'orch')")
                refused = subprocess.run([sys.executable, '-c', probe, str(folder / 'scripts'), str(home)],
                                         env=env, capture_output=True, text=True)
                self.assertIn('Round already exists', refused.stderr)
                self.assertEqual(contents(path.parent), before)
                run(folder, entry, 'session', 'deactivate', '--force-unfinished', '--reason=x')
                run(folder, entry, 'session', 'activate')
                after = contents(path.parent)
                self.assertEqual({k: v for k, v in after.items() if '-r1.' in k}, before)
                self.assertTrue(after['sid-r2.jsonl'], 'an older tool opens its own next round')
                [shown] = json.loads(run(now, *board))['ledgers']
                self.assertEqual(shown['status'], 'ok')
                rounds = json.loads(run(now, 'herdr-panel/lat_panel.py', 'board', 'ledger-rounds', *board[3:]))
                self.assertEqual([(r['round'], r['status']) for r in rounds['earlier']], [(1, 'ok')], rounds)
                run(now, entry, 'ledger', 'downgrade', '--ledger', path)
                shown = json.loads(run(folder, entry, 'ledger', 'show', '--ledger', path))
                self.assertEqual(shown['items'][0]['status'], 'in_progress')
                run(folder, entry, 'ledger', 'block', '1', '--reason=x', '--ledger', path, '--by=orch')


class Growth(Case):
    def test_two_thousand_changes(self):
        """A 100-row ledger, one line per change."""
        doc = dict(orchestrator='orch', session_id='sid', workspace=str(self.root), integration_branch=None,
                   items=[], reviews=[], problems=[], history=[], next_id=1, updated_at='',
                   created_at='2030-01-01T00:00:00+00:00')
        self.path.parent.mkdir(parents=True)
        tip, before, sizes = _journal.ZERO, None, {}
        with self.path.with_suffix('.delta').open('wb') as log:
            for number in range(2000):
                if number % 20 == 0:
                    fields = dict.fromkeys(('model branch worktree base_commit owned_resources live_actions preflight '
                                            'visual_acceptance full_suite runs temp_paths tag agent estimate').split(), 'x' * 100)
                    doc['items'].append(row(doc['next_id'], ticket=f'T{number // 100}', stage='other', progress='',
                                            files=[], depends_on=[], evidence_kinds=['file'], started_at=None,
                                            assigned_at='2030-01-01T00:00:00+00:00', deadline=None,
                                            blocked_reason=None, blocked_from=None, tiny=False, **fields))
                    doc['items'][-1]['estimate'] = None
                    doc['next_id'] += 1
                else:
                    doc['items'][-1]['history'].append(dict(action='estimate', at='2030-01-01T00:00:00+00:00', by='x' * 20))
                doc['updated_at'] = str(number)
                tip, line = _journal.step(tip, 'add', before, doc)
                log.write(line)
                entry = json.loads(line)
                before = _journal.apply(before, entry['change']) if number else entry['doc']
                sizes[number + 1] = log.tell()
        self.path.with_suffix('.delta-tip').write_text(json.dumps(tip))
        self.assertLess(sizes[2000], sizes[1000] * 2.2)
        self.assertLess(sizes[2000], 8_000_000)
        read(self.path)
        view = HERE.parent / 'herdr-panel/ledger_view.py'
        taken = []
        for _ in range(5):
            started = time.perf_counter()
            done = subprocess.run([sys.executable, view, self.path], capture_output=True, text=True,
                                  env=dict(os.environ, HOME=str(self.root)))
            taken.append(time.perf_counter() - started)
            self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(len(json.loads(done.stdout)['items']), 100)
        print(f'2000 changes: {sizes[2000]} bytes, read {min(taken):.2f}-{max(taken):.2f}s', file=sys.stderr)
        self.assertLess(min(taken), 1.5)


if __name__ == '__main__':
    unittest.main()
