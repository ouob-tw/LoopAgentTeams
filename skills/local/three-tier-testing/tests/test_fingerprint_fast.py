"""In-memory content hashing, batched image versions, fast selection and the reaper-log
dispatch (ouob-tw/LoopAgentTeams-work#1144). Expected ids come from Git itself."""
import hashlib
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_gate import GIT_ENV, SCRIPT, gate  # noqa: E402

ENV_FILES = {'.suite-gate/env/Dockerfile': 'FROM scratch\nCOPY inputs/lock /lock\n',
             '.suite-gate/env/inputs.txt': '# listed\nlock\n\napi/deps.txt\n',
             'lock': 'v1\n', 'api/deps.txt': 'a\n'}


def median_ms(call, runs=5):
    call()  # warm up
    times = []
    for _ in range(runs):
        started = time.perf_counter()
        call()
        times.append((time.perf_counter() - started) * 1000)
    return statistics.median(times)


class RepoCase(unittest.TestCase):

    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='fingerprint-fast-')
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name).resolve()
        env = mock.patch.dict(os.environ, dict(GIT_ENV, XDG_STATE_HOME=str(self.tmp / 'state'),
                                               SUITE_GATE_CONFIG=str(self.tmp / 'no-config.json'),
                                               SUITE_GATE_HCOM='/bin/false', HOME=str(self.tmp),
                                               SUITE_GATE_STATE_DIR=str(self.tmp / 'gate')), clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.repo = self.new_repo('repo')

    def new_repo(self, name, *options):
        repo = self.tmp / name
        repo.mkdir()
        self.git('init', '-q', '-b', 'main', *options, cwd=repo)
        return repo

    def git(self, *args, cwd=None, env=None, text=None):
        return subprocess.run(['git', *args], cwd=cwd or self.repo, check=True, input=text,
                              capture_output=True, text=True, env=dict(os.environ, **(env or {}))).stdout

    def write(self, files, repo=None):
        for name, text in files.items():
            path = (repo or self.repo) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)

    def commit(self, repo=None):
        self.git('add', '-A', cwd=repo)
        self.git('commit', '-qm', 'x', '--allow-empty', cwd=repo)
        return self.git('rev-parse', 'HEAD', cwd=repo).strip()

    def git_tree(self, include=(), commit=None, scope=None, repo=None):
        """The tree id by Git's own index and write-tree, in a copy so the repo stays as it is."""
        copy = Path(tempfile.mkdtemp(dir=self.tmp)) / 'copy'
        shutil.copytree(repo or self.repo, copy, symlinks=True)
        env = {'GIT_INDEX_FILE': str(copy.parent / 'index')}
        if commit:
            self.git('read-tree', commit, cwd=copy, env=env)
        else:
            shutil.copy2(copy / '.git/index', copy.parent / 'index')
            self.git('add', '-A', cwd=copy, env=env)
        if include:
            self.git('add', '-f', '--', *include, cwd=copy, env=env)
        if scope is not None:
            listed = self.git('ls-files', '-s', '-z', cwd=copy, env=env).split('\0')
            kept = [e for e in listed if e and any(gate.glob_match(e.split('\t', 1)[1], p) for p in scope)]
            env = {'GIT_INDEX_FILE': str(copy.parent / 'scoped')}
            self.git('update-index', '-z', '--index-info', cwd=copy, env=env,
                     text=''.join(e + '\0' for e in kept))
        return self.git('write-tree', cwd=copy, env=env).strip()

    def stored(self, repo=None):
        """Every file under .git (objects, index, refs) with its size and change time."""
        return {p: (p.stat().st_size, p.stat().st_mtime_ns)
                for p in ((repo or self.repo) / '.git').rglob('*') if p.is_file()}

    def assert_same_tree(self, repo=None, by_git=False, **options):
        before = self.stored(repo)
        found = gate.content_tree(repo or self.repo, **options)
        after = self.stored(repo)
        if by_git:  # Git renews the time of an object it finds already there; it writes none
            before, after = ({p: size for p, (size, _) in files.items()} for files in (before, after))
        self.assertEqual(after, before)
        self.assertEqual(found, self.git_tree(repo=repo, **options))
        return found


class ContentTreeTest(RepoCase):

    def setUp(self):
        super().setUp()
        self.write({
            '.gitignore': '*.env\nignored/\n', 'top.py': 'x\n', 'gone.py': 'x\n', 'swap': 'file\n',
            'dir/a': '1\n', 'dir/b/c': '2\n',
            # A directory sorts as `lib/`: after `lib-x` and `lib.py`, before `lib0`.
            'lib/a.py': '1\n', 'lib-x': '2\n', 'lib.py': '3\n', 'lib0': '4\n', 'lib/b/c.py': '5\n',
            'lib/b.py': '6\n', '測試/檔 案\t一\n.txt': '7\n'})
        (self.repo / 'run.sh').write_text('#!/bin/sh\n')
        (self.repo / 'run.sh').chmod(0o755)
        (self.repo / 'link').symlink_to('lib/a.py')
        self.head = self.commit()

    def make_dirty(self):
        self.write({'top.py': 'changed\n', 'new/deep/file.py': 'n\n', 'ignored/x': 'i\n',
                    'lib/a.py': 'staged\n', 'made.py': 'x\n'})
        self.git('add', 'lib/a.py', 'made.py')
        self.git('add', '-N', 'new/deep/file.py')
        self.write({'lib/a.py': 'changed again\n', 'new/other': 'o\n'})
        (self.repo / 'made.py').unlink()
        (self.repo / 'gone.py').unlink()
        (self.repo / 'swap').unlink()
        self.write({'swap/inner': 'now a directory\n'})
        shutil.rmtree(self.repo / 'dir')
        (self.repo / 'dir').write_text('now a file\n')
        (self.repo / 'run.sh').chmod(0o644)
        (self.repo / 'lib.py').chmod(0o755)
        (self.repo / 'link').unlink()
        (self.repo / 'link').symlink_to('elsewhere')
        (self.repo / 'new/link').symlink_to('nowhere')

    def test_a_commit_and_its_scopes(self):
        self.assertEqual(self.assert_same_tree(commit=self.head),
                         self.git('rev-parse', 'HEAD^{tree}').strip())
        self.make_dirty()  # must not show
        for commit in (self.head, 'HEAD', 'HEAD^{tree}'):
            for scope in (None, ['lib/**'], ['**/*.py', 'lib0'], ['lib*'], ['測試/**'], ['no/such'], []):
                with self.subTest(commit=commit, scope=scope):
                    self.assert_same_tree(commit=commit, scope=scope)

    def test_head_is_read_again_wherever_its_branch_is_kept(self):
        seen = {gate.content_tree(self.repo, commit='HEAD')}
        self.write({'top.py': 'next\n'})
        self.commit()
        seen.add(self.assert_same_tree(commit='HEAD'))
        self.assertEqual(len(seen), 2)
        self.git('pack-refs', '--all')
        self.assertIn(self.assert_same_tree(commit='HEAD'), seen)
        linked = self.tmp / 'linked'
        self.git('worktree', 'add', '-q', '-b', 'other', str(linked), self.head)
        tree = self.git('rev-parse', 'HEAD^{tree}', cwd=linked).strip()
        self.assertEqual(gate.content_tree(linked, commit='HEAD'), tree)
        self.git('checkout', '-q', '--detach', 'main~0', cwd=linked)
        self.assertNotEqual(gate.content_tree(linked, commit='HEAD'), tree)

    def test_a_work_tree_clean_and_dirty(self):
        self.assertEqual(self.assert_same_tree(), self.git('rev-parse', 'HEAD^{tree}').strip())
        self.make_dirty()
        for scope in (None, ['lib/**', 'swap/**'], ['new/**', '*.sh'], ['no/such']):
            with self.subTest(scope=scope):
                self.assert_same_tree(scope=scope)

    def test_included_files_from_the_work_tree(self):
        self.make_dirty()
        self.write({'.env': 'k\n', 'cfg/a.env': 'k\n', 'lib/z.env': 'k\n'})
        include = ['.env', 'cfg/*.env', 'lib/*.env', 'top.py', 'swap/inner', 'dir', 'none.env']
        paths = [p for p in include if '*' not in p and p != 'none.env'] + ['cfg/a.env', 'lib/z.env']
        for commit in (None, self.head):
            for scope in (None, ['lib/**', '**/*.env']):
                with self.subTest(commit=commit, scope=scope):
                    before = self.stored()
                    found = gate.content_tree(self.repo, include, commit, scope)
                    self.assertEqual(self.stored(), before)
                    self.assertEqual(found, self.git_tree(paths, commit, scope))

    def test_a_merge_conflict_counts_as_the_work_tree_has_it(self):
        self.git('checkout', '-qb', 'side')
        self.write({'top.py': 'side\n', 'gone.py': 'side\n'})
        self.commit()
        self.git('checkout', '-q', 'main')
        self.write({'top.py': 'main\n'})
        (self.repo / 'gone.py').unlink()
        self.commit()
        merged = subprocess.run(['git', 'merge', 'side'], cwd=self.repo, capture_output=True)
        self.assertEqual(merged.returncode, 1)
        self.assert_same_tree()

    def test_content_git_converts_or_nests(self):
        def attributes():
            self.write({'.gitattributes': '*.txt text\n', 'crlf.txt': 'a\r\nb\r\n'})

        def autocrlf():
            self.git('config', 'core.autocrlf', 'input')
            self.write({'crlf': 'a\r\nb\r\n'})

        def filemode():
            self.git('config', 'core.fileMode', 'false')
            self.write({'new.sh': 'x\n'})
            (self.repo / 'new.sh').chmod(0o755)

        def nested():
            self.new_repo('repo/nested')
            self.write({'nested/x': 'x\n'})
            self.commit(self.repo / 'nested')

        for change in (attributes, autocrlf, filemode, nested):
            with self.subTest(change.__name__):
                change()
                self.assert_same_tree(by_git=True)

    def test_a_sha256_repository_and_an_unborn_branch(self):
        repo = self.new_repo('wide', '--object-format=sha256')
        self.write({'a/b': '1\n', 'a.b': '2\n'}, repo)
        self.git('add', 'a.b', cwd=repo)
        self.assertEqual(len(self.assert_same_tree(repo)), 64)
        self.commit(repo)
        self.assert_same_tree(repo, commit='HEAD', scope=['a/**'])

    def test_folder_trees_are_those_git_has(self):
        self.assertEqual(gate.content_snapshot(self.repo).folder_trees('lib/b'), {
            path: self.git('rev-parse', f'HEAD:{path}').strip() for path in ('lib', 'lib/b')})
        self.assertEqual(gate.content_snapshot(self.repo).folder_trees('.'), {})

    def test_an_unknown_commit_is_an_error(self):
        for commit in ('no-such-branch', '1' * 40):
            with self.assertRaises(RuntimeError):
                gate.content_tree(self.repo, commit=commit)

    def test_only_a_stored_tree_can_be_read_back(self):
        self.write({'lib/new.py': 'n\n'})
        tree = gate.content_tree(self.repo)
        self.assertEqual(gate.subtrees(self.repo, [f'{tree}:lib']), [None])
        self.assertEqual(gate.stored_tree(self.repo), tree)
        self.assertNotEqual(gate.subtrees(self.repo, [f'{tree}:lib']), [None])


class SuiteFingerprintTest(RepoCase):

    def setUp(self):
        super().setUp()
        self.suites = [{'cwd': 'api', 'command': 'run api', 'depends_on': ['lib/**']},
                       {'cwd': 'web', 'command': 'run web'},
                       {'cwd': 'bare', 'command': 'run bare', 'depends_on': [], 'container': False},
                       {'cwd': '.', 'command': 'run all'}]
        self.registry = {'full_suites': self.suites, 'fingerprint_include': ['api/*.env']}
        self.write({**ENV_FILES, '.suite-gate.json': json.dumps(self.registry), '.gitignore': '*.env\n',
                    'api/x.py': '1\n', 'web/x.py': '1\n', 'bare/x.py': '1\n', 'lib/x.py': '1\n',
                    'api/k.env': 'k\n'})
        self.head = self.commit()

    def version(self, commit=None):
        def read(name):
            return (self.git('show', f'{commit}:{name}') if commit else (self.repo / name).read_text()).encode()
        listed = [line for line in read('.suite-gate/env/inputs.txt').decode().splitlines()
                  if line and not line.startswith('#')]
        names = ['.suite-gate/env/Dockerfile', '.suite-gate/env/inputs.txt', *listed]
        return hashlib.sha256(b''.join(map(read, names))).hexdigest()[:12]

    def expected(self, suite, commit=None):
        scope = None
        if 'depends_on' in suite:
            scope = [f"{suite['cwd']}/**", '.suite-gate.json', '.suite-gate.d/**', '.gitignore',
                     'api/*.env', *suite['depends_on']]
        text = f"{self.git_tree(['api/k.env'], commit, scope)}\0shell\0{suite['command']}\0{suite['cwd']}"
        if suite.get('container') is not False:
            text += '\0' + self.version(commit)
        return hashlib.sha256(text.encode()).hexdigest()

    def prints(self, commit=None):
        return [gate.suite_fingerprint(self.repo, self.registry, s, commit) for s in self.suites]

    def assert_expected(self, commit=None):
        found = self.prints(commit)
        self.assertEqual(found, [self.expected(s, commit) for s in self.suites])
        return found

    def test_same_as_git_and_the_work_tree_image_files_do_not_leak_into_a_commit(self):
        clean = self.assert_expected(self.head)
        self.assertEqual(self.prints(), clean)
        self.write({'lock': 'v2\n', '.suite-gate/env/Dockerfile': 'FROM other\n'})
        self.assertEqual(self.assert_expected(self.head), clean)
        dirty = self.assert_expected()
        # `api` and `bare` do not count those files as content, so only the image tells.
        self.assertNotEqual(dirty[0], clean[0])
        self.assertEqual(dirty[2], clean[2])
        self.assertEqual(self.assert_expected(self.commit()), dirty)

    def test_an_included_file_counts_from_the_work_tree(self):
        before = self.prints(self.head)
        self.write({'api/k.env': 'other\n'})
        self.assertNotEqual(self.assert_expected(self.head)[0], before[0])

    def test_a_bad_image_contract_in_the_commit_differs_from_none(self):
        self.write({'.suite-gate/env/inputs.txt': 'missing\n'})
        head = self.commit()
        with self.assertRaises(ValueError):
            gate.environment_version(self.repo, commit=head)
        bad = self.prints(head)
        shutil.rmtree(self.repo / '.suite-gate')
        head = self.commit()
        self.assertIsNone(gate.environment_version(self.repo, commit=head))
        none = self.prints(head)
        self.assertNotEqual(bad[0], none[0])
        self.assertEqual(bad[2], none[2])
        self.write({'.suite-gate/env/Dockerfile/x': 'a directory\n'})
        with self.assertRaises(ValueError):
            gate.environment_version(self.repo, commit=self.commit())

    def test_sixteen_suites_of_a_commit_take_at_most_80_ms(self):
        suites = [{'cwd': f'part{i}', 'command': 'run', 'depends_on': [f'part{i + 1}/**', 'lib/x.py']}
                  for i in range(16)]
        registry = {'full_suites': suites, 'local_only': {'paths': ['part3/live/**']}}
        self.write({f'part{i}/d{j}/f{k}.py': f'{i} {j} {k}\n'
                    for i in range(17) for j in range(10) for k in range(10)})
        self.write(ENV_FILES)
        self.commit()

        def all_suites():
            gate._snapshot_of.cache_clear()  # as in a new process
            return [gate.suite_fingerprint(self.repo, registry, s, 'HEAD') for s in suites]

        self.assertEqual(len(set(all_suites())), 16)
        taken = median_ms(all_suites)
        print(f'16 x suite_fingerprint(HEAD), no snapshot kept: {taken:.1f} ms', file=sys.stderr)
        self.assertLessEqual(taken, 80)


class SelectTestsTest(RepoCase):

    def slow_select(self, changed, rules):
        """The plain reading of the map: every path against every glob."""
        files = [p for p in self.git('ls-files', '-co', '-z', '--exclude-standard').split('\0')
                 if p and (self.repo / p).is_file()]

        def matches(path, patterns):
            return next((p for p in patterns if gate.glob_match(path, p)), None)
        selected, fallback = {}, []
        for path in changed:
            is_test = any(matches(path, r['tests']) for r in rules)
            if is_test and path in files:
                selected.setdefault(path, []).append('test file changed')
            hits = [(r, matches(path, r['paths'])) for r in rules if matches(path, r['paths'])]
            for rule, hit in hits:
                tests = [f for f in files if matches(f, rule['tests'])]
                if not tests:
                    fallback.append((path, f'{hit} maps to tests that match no file: '
                                     + ', '.join(rule['tests'])))
                for test in tests:
                    selected.setdefault(test, []).append(f'{path} matches {hit}')
            if not is_test and not hits:
                fallback.append((path, 'not in the affected-test map'))
        return selected, fallback

    def test_ten_files_against_500_rules_select_the_same_tests_within_30_ms(self):
        self.write({name: 'x\n' for i in range(100) for name in
                    (f'src/m{i}/a.py', f'src/m{i}/deep/b.py', f'tests/m{i}/test_a.py', f'tests/m{i}/test_b.py')})
        self.commit()
        (self.repo / 'tests/m7/test_b.py').unlink()
        self.write({'tests/m8/test_new.py': 'x\n'})
        shapes = [(['src/m{0}/**'], ['tests/m{0}/test_*.py']),
                  (['src/m{0}/a.py', 'src/m{0}/*.py'], ['tests/m{0}/test_a.py', 'tests/m{0}/test_?.py']),
                  (['**/m{0}/deep/*'], ['tests/m{0}/**']),
                  (['src/m{0}/deep/b.py'], ['tests/m{0}/test_b.py', 'tests/gone{0}.py']),
                  (['tests/m{0}/test_a.py', 'docs{0}/**'], ['tests/gone{0}/*.py'])]
        rules = [{key: [p.format(i) for p in patterns] for key, patterns in zip(('paths', 'tests'), shape)}
                 for i in range(100) for shape in shapes]
        changed = ['src/m1/a.py', 'src/m2/deep/b.py', 'src/m7/deep/b.py', 'src/m3/new.py',
                   'tests/m4/test_a.py', 'tests/m7/test_b.py', 'tests/m8/test_new.py', 'docs9/x.md',
                   'README.md', 'src/m99/deep/b.py']
        self.assertEqual((len(rules), len(changed)), (500, 10))
        amap = {'rules': rules, 'shared': [], 'release': None}
        found = gate.select_tests(self.repo, changed, amap)
        self.assertEqual(found, self.slow_select(changed, rules))
        self.assertEqual(list(found[0]), list(self.slow_select(changed, rules)[0]))
        # In a new process every wildcard of the map is compiled before the first match.
        gate._glob_regex.cache_clear()
        compiled = []

        def match(path, pattern):
            compiled.append(gate._glob_regex.cache_info().misses)
            return gate._glob_regex(pattern).fullmatch(path) is not None

        with mock.patch.object(gate, 'glob_match', match):
            gate.select_tests(self.repo, changed, amap)
        wildcards = {p for r in rules for p in r['paths'] + r['tests'] if '*' in p or '?' in p}
        self.assertEqual({*compiled, gate._glob_regex.cache_info().misses}, {len(wildcards) + 1})
        taken = median_ms(lambda: gate.select_tests(self.repo, changed, amap))
        print(f'select_tests, 10 files x 500 rules: {taken:.1f} ms', file=sys.stderr)
        self.assertLessEqual(taken, 30)


class ReapDispatchTest(RepoCase):

    def run_gate(self, command):
        with mock.patch.object(gate, 'reaped_during', wraps=gate.reaped_during) as read, \
                mock.patch.dict(os.environ, SUITE_GATE_REAP_WAIT='0'):
            run = gate.Gate([command], self.repo, None, gate.load_config())
            try:
                result = run.execute(None)
            finally:
                run.release()
        return result, read.call_count, gate.read_records()[-1]

    def interrupt_affected(self, reap):
        """SIGTERM a running `affected`: (its stderr, the group in its summary, seconds to end)."""
        running = self.tmp / 'running'
        self.write({'.suite-gate.json': json.dumps({
            'integration_branch': 'main', 'full_suites': [{'cwd': '.', 'command': 'true'}],
            'affected': {'commands': {'.': f'touch {running}; sleep 30 # {{tests}}'},
                         'map': [{'paths': ['**'], 'tests': ['test_a.py']}]}}), 'test_a.py': 'x\n'})
        base = self.commit()
        self.write({'a.py': f'{reap}\n'})
        self.commit()
        gate.reaper_log().write_text('')
        proc = subprocess.Popen([sys.executable, str(SCRIPT), 'affected', '--base', base, '--purpose', 'pre-merge'],
                                cwd=self.repo, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 30
            while not running.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            if not running.exists():
                proc.terminate()
                self.fail(proc.communicate(timeout=30)[1])
            if reap:
                self.log_reaped(range(1))
            started = time.monotonic()
            proc.send_signal(signal.SIGTERM)
            err = proc.communicate(timeout=30)[1]
        finally:
            proc.kill()
            proc.wait()
        running.unlink()
        self.assertEqual(proc.returncode, 143, err)
        summary = gate.read_records()[-1]
        self.assertTrue(summary['interrupted'])
        return err, summary['groups'][0], time.monotonic() - started

    def test_an_interrupted_gate_names_what_the_reaper_ended(self):
        err, group, seconds = self.interrupt_affected(reap=True)
        self.assertEqual([entry['pid'] for entry in group['reaped']], [879748])
        self.assertIn('the LAT service reaper ended 1 process(es)', err)
        self.assertLess(seconds, 10)  # one look: the reaper may be waiting for this gate to go
        err, group, _ = self.interrupt_affected(reap=False)
        self.assertEqual(group['reaped'], [])
        self.assertNotIn('service reaper', err)

    def setUp(self):
        super().setUp()
        log = gate.reaper_log()
        self.assertTrue(log.is_relative_to(self.tmp))
        log.parent.mkdir(parents=True)
        self.log_reaped(range(30))

    def log_reaped(self, seconds):
        # A captured record (2026-12-27), moved to this repo and to now.
        gate.reaper_log().write_text(''.join(json.dumps({
            'time': (datetime.now(timezone.utc) + timedelta(seconds=s)).isoformat(timespec='seconds'),
            'trigger': 'manual', 'pid': 879748, 'command': 'server', 'cwd': str(self.repo), 'agent': 'a',
            'why': 'owner agent ended', 'signal': 'SIGTERM', 'result': 'exited after SIGTERM'}) + '\n'
            for s in seconds))

    def test_a_plain_failure_never_reads_the_reaper_log(self):
        for code in (1, 2):
            with self.subTest(code=code):
                result, reads, record = self.run_gate(f'exit {code}')
                self.assertEqual((result, reads, record['reaped']), (code, 0, []))

    def test_a_run_a_signal_ended_reads_it(self):
        for command in ('exit 143', 'kill -TERM $$'):
            with self.subTest(command=command):
                result, reads, record = self.run_gate(f'sleep 1.1; {command}')
                self.assertEqual((result, reads), (143, 1))
                self.assertEqual(record['reaped'][0]['pid'], 879748)

    def test_the_dispatch_itself(self):
        now = datetime.now(timezone.utc)
        with mock.patch.object(gate, 'reaped_during', return_value=['x']) as read:
            taken = median_ms(lambda: gate.reaped_records(1, self.repo, now, now))
            self.assertEqual(read.call_count, 0)
            for code in (-15, 128, 143):
                self.assertEqual(gate.reaped_records(code, self.repo, now, now), ['x'])
            self.assertEqual(read.call_count, 3)
        print(f'reaper dispatch after exit 1: {taken:.4f} ms', file=sys.stderr)
        self.assertLessEqual(taken, 10)


if __name__ == '__main__':
    unittest.main()
