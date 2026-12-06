"""A run sent to another host uses, in every uv project of the copy (a directory with a
tracked uv.lock), the Python major.minor this host resolves for it, however the command
gets there; the project of the directory sent is prepared first; a project whose version
cannot be resolved keeps the work tree here, and a host whose login account is uid 0 is not
used. A fake `uv` first on PATH (here and, through the fake `ssh`, on the remotes/<name>
hosts) logs each call and keeps its Pythons and answers in files beside that side's home;
no test reaches a real host, the real config or a real uv."""
import json
import os
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_suite_gate import GateCase, git  # noqa: E402
from test_suite_gate_remote import RemoteMixin  # noqa: E402

# The fake uv. Its files sit beside $HOME: tmp/ here, remotes/<name>/ on a host.
#   uv-calls.jsonl  every call: args, cwd, UV_PYTHON
#   uv-find.json    {"<real dir>" or "*": "<version>"} for `uv python find --show-version`
#   pythons         the Pythons `uv python find <v>` finds (`uv python install` adds one)
#   install-fail, sync-fail  make that step fail
#   sync-extra-fail `uv sync` with any --extra fails as for an extra without a wheel there
#   sync-clash      `uv sync` with two --extra fails as for extras declared incompatible
#   sync-wait       `uv sync` waits (up to 60s) until a file sync-go is there
FAKE_UV = '''#!{python}
import json, os, sys
from pathlib import Path
base = Path(os.environ['HOME']).parent
args = sys.argv[1:]
with open(base / 'uv-calls.jsonl', 'a') as log:
    log.write(json.dumps({{'args': args, 'cwd': os.getcwd(),
                          'python': os.environ.get('UV_PYTHON')}}) + '\\n')
while args and args[0].startswith('-'):  # global switches (-q, --offline)
    args = args[1:]
have = (base / 'pythons').read_text().split() if (base / 'pythons').exists() else []
if args[:3] == ['python', 'find', '--show-version']:
    found = json.loads((base / 'uv-find.json').read_text()) \\
        if (base / 'uv-find.json').exists() else {{}}
    version = found.get(os.path.realpath(os.getcwd())) or found.get('*')
    if version:
        print(version)
        sys.exit(0)
    sys.exit('error: No interpreter found')
if args[:2] == ['python', 'find']:
    sys.exit(0 if args[2] in have else 2)
if args[:2] == ['python', 'install']:
    if (base / 'install-fail').exists():
        sys.exit('error: Failed to download cpython-' + args[2])
    print('Installed Python ' + args[2])
    (base / 'pythons').write_text(' '.join(have + [args[2]]))
    sys.exit(0)
if args[:1] == ['sync']:
    if (base / 'sync-wait').exists():
        import time
        end = time.monotonic() + 60
        while not (base / 'sync-go').exists() and time.monotonic() < end:
            time.sleep(0.05)
    if (base / 'sync-fail').exists():
        sys.exit('error: Distribution `x` can\\'t be installed because it doesn\\'t have a '
                 'wheel for the current platform')
    if (base / 'sync-extra-fail').exists() and '--extra' in args:
        sys.exit("error: Distribution `extra-only` can't be installed because it doesn't "
                 'have a wheel for the current platform')
    if (base / 'sync-clash').exists() and args.count('--extra') > 1:
        sys.exit('error: Extras `a` and `b` are incompatible with the declared conflicts')
    venv = Path('.venv')
    venv.mkdir(exist_ok=True)
    (venv / '.gitignore').write_text('*\\n')
    (venv / 'pyvenv.cfg').write_text('version_info = '
                                     + args[args.index('--python') + 1] + '.0\\n')
    print('Installed packages')
    sys.exit(0)
if args[:1] == ['run']:
    i, script = 1, False
    while i < len(args) and args[i].startswith('-'):
        if args[i] == '--directory':
            os.chdir(args[i + 1])
        script = script or args[i] == '--script'
        if args[i] == '--script' and not os.path.isfile(args[i + 1]):
            sys.exit('error: Failed to read from file `' + args[i + 1] + '`')
        i += 2 if args[i] in ('--directory', '--project', '--extra', '--group', '--python',
                              '-p', '--with') else 1
    command = [sys.executable, *args[i:]] if script else args[i:]
    if command[:1] == ['python']:
        command[0] = sys.executable
    os.execvp(command[0], command)
sys.exit('fake uv: not supported: ' + ' '.join(args))
'''


class PythonCase(RemoteMixin, GateCase):
    """This host braked, host s3 reachable, the fake uv first on PATH on both sides."""

    def setUp(self):
        super().setUp()
        uv = self.tmp / 'uv-bin/uv'
        uv.parent.mkdir()
        uv.write_text(FAKE_UV.format(python=sys.executable))
        uv.chmod(0o755)
        self.env['PATH'] = f"{uv.parent}{os.pathsep}{self.env['PATH']}"
        self.add_host('s3')
        self.brake_here()

    def project(self, rel='.', pin=None):
        """Make rel a uv project (pyproject.toml, uv.lock), pinned by a tracked
        .python-version holding pin when given; committed."""
        where = self.repo / rel
        where.mkdir(parents=True, exist_ok=True)
        (where / 'pyproject.toml').write_text(f'[project]\nname = "p{len(rel)}"\n')
        (where / 'uv.lock').write_text(f'version = 1\n# {rel}\n')
        if pin is not None:
            (where / '.python-version').write_text(f'{pin}\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, f'project {rel}')
        return where

    def here_finds(self, versions):
        """What `uv python find --show-version` answers here: {dir or '*': version}."""
        found = {k if k == '*' else os.path.realpath(k): v for k, v in versions.items()}
        (self.tmp / 'uv-find.json').write_text(json.dumps(found))

    def uv_calls(self, host=None):
        path = (self.remotes / host if host else self.tmp) / 'uv-calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] \
            if path.exists() else []

    def ran(self, host='s3', words=('run',)):
        """[(directory in the copy there, UV_PYTHON)] of the host's uv calls starting with
        words."""
        out = []
        for call in self.uv_calls(host):
            args = call['args']
            while args and args[0].startswith('-'):  # uv's global switches
                args = args[1:]
            if tuple(args[:len(words)]) == tuple(words):
                cwd = call['cwd'].split('/tree', 1)[1].lstrip('/') or '.'
                out.append((cwd, call['python']))
        return out

    def run_there(self, command, cwd=None):
        result = self.gate('run', '--', command, cwd=cwd)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3', result.stderr)
        return result

    def assert_clean_here(self):
        status = git_status(self.repo)
        self.assertEqual(status, '', 'the work tree here was changed')


def git_status(repo):
    import subprocess
    from test_suite_gate import GIT_ENV
    return subprocess.run(['git', 'status', '--porcelain'], cwd=repo, capture_output=True,
                          text=True, env=GIT_ENV, check=True).stdout


class VersionSourceTests(PythonCase):
    def test_a_tracked_python_version_file_decides_and_its_project_is_prepared_there(self):
        self.project(pin='3.13')
        self.here_finds({'*': '3.15.2'})  # what uv would pick here does not count
        result = self.run_there('uv run python -c "print(42)"')
        self.assertIn('42', result.stdout)
        self.assertEqual(self.ran(), [('.', '3.13')])
        self.assertEqual(self.ran(words=('python', 'install')), [('.', '3.13')])
        [sync] = [c['args'] for c in self.uv_calls('s3') if c['args'][:1] == ['sync']]
        self.assertEqual(sync, ['sync', '--frozen', '--python', '3.13'])
        self.assertIn('[s3 prepare] Installed Python 3.13', result.stderr)
        self.assertIn('[s3 prepare] .: preparing Python 3.13', result.stderr)
        self.assertEqual(self.uv_calls(), [], 'nothing was asked of uv here')
        self.assert_clean_here()

    def test_without_a_pin_the_python_of_the_projects_venv_decides(self):
        where = self.project()
        (where / '.venv').mkdir()
        (where / '.venv/.gitignore').write_text('*\n')
        (where / '.venv/pyvenv.cfg').write_text('home = /x\nversion_info = 3.12.4\n')
        self.here_finds({'*': '3.15.2'})
        # A venv whose interpreter is gone does not count: uv's pick here does.
        self.run_there('uv run python -c pass # no interpreter')
        (where / '.venv/bin').mkdir()
        (where / '.venv/bin/python').symlink_to(sys.executable)
        self.run_there('uv run python -c pass')
        self.assertEqual(self.ran(), [('.', '3.15'), ('.', '3.12')])

    def test_without_a_pin_or_venv_the_python_uv_picks_here_decides(self):
        self.project()
        self.here_finds({'*': '3.11.9'})
        self.run_there('uv run python -c pass')
        self.assertEqual(self.ran(), [('.', '3.11')])
        self.assertEqual([c['args'] for c in self.uv_calls()],
                         [['python', 'find', '--show-version']])

    def test_a_coarse_pin_is_resolved_to_the_minor_version_uv_picks_for_it_here(self):
        for pin in ('3', '>=3.11'):
            with self.subTest(pin=pin):
                (self.remotes / 's3/uv-calls.jsonl').unlink(missing_ok=True)
                self.project(pin=pin)
                self.here_finds({str(self.repo): '3.13.2'})
                self.run_there(f'uv run python -c pass # {pin}')
                self.assertEqual(self.ran(), [('.', '3.13')])


class EveryProjectTests(PythonCase):
    def test_one_command_entering_two_projects_uses_each_ones_version_there(self):
        self.project(pin='3.13')
        self.project('tools', pin='3.12')
        self.run_there('uv run python -c pass && cd tools && uv run python -c pass '
                       '&& uv run --directory .. python -c pass')
        self.assertEqual(self.ran(), [('.', '3.13'), ('tools', '3.12'), ('tools', '3.13')])
        # uv's own --project / --directory=, but not the same words given to the program run.
        (self.remotes / 's3/uv-calls.jsonl').unlink()
        (self.repo / 'job.py').write_text('pass\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'a script')
        self.run_there('uv run --project tools python -c pass && '
                       'uv run --directory=tools python -c pass && '
                       'uv run python -c pass --project tools --directory tools && '
                       'uv run --script job.py --project tools && '
                       'uv -q run python -c pass --project tools && '
                       'uv -q run --project tools python -c pass')
        self.assertEqual([v for _, v in self.ran()],
                         ['3.12', '3.12', '3.13', '3.13', '3.13', '3.12'])

    def test_a_suite_in_a_subdirectory_going_back_up_and_a_script_calling_uv_use_the_roots(self):
        # The gohakka-infra shape: the suite runs in tests/integration (no uv.lock of its
        # own), goes back to the root and runs a script that calls uv.
        self.project(pin='3.13')
        sub = self.repo / 'tests/integration'
        sub.mkdir(parents=True)
        (sub / 'run.sh').write_text('cd "$(dirname "$0")" && uv run python -c pass\n')
        (self.repo / 'scripts').mkdir()
        (self.repo / 'scripts/it.sh').write_text('uv run python -c pass\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'integration')
        self.run_there('cd ../.. && sh scripts/it.sh && sh tests/integration/run.sh', cwd=sub)
        self.assertEqual(self.ran(), [('.', '3.13'), ('tests/integration', '3.13')])
        # The project tests/integration belongs to (the root) was prepared.
        self.assertEqual(self.ran(words=('sync',)), [('.', '3.13')])

    def test_a_project_whose_version_cannot_be_resolved_keeps_the_work_tree_here(self):
        for case in ('first', 'second'):
            with self.subTest(case=case):
                self.project(f'{case}-a', pin='3.13' if case == 'second' else None)
                self.project(f'{case}-b', pin='3.12' if case == 'first' else None)
                self.here_finds({})  # uv picks nothing here
                missing = f'{case}-a' if case == 'first' else f'{case}-b'
                calls = len(self.ssh_calls())
                proc = self.start('run', '--', f'cd {case}-a && uv run python -c pass && '
                                  f'cd ../{case}-b && uv run python -c pass')
                reason = f'查不出 Python 版本：{missing}'
                self.wait_until(lambda: {'s3': reason} in self.waiter_reasons(),
                                message=f'the reason {reason}')
                status = self.gate('status')
                self.assertIn(f'not on s3: {reason}', status.stdout)
                self.assertIn(f'not on s3: {reason}', self.read_until(proc, 'stderr', reason))
                self.unbrake_here()
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertIsNone(self.records()[-1]['host'])
                self.assertEqual(len(self.ssh_calls()), calls, 'no other host was contacted')
                self.brake_here()
                # Clean up for the next case: these projects stay committed but pinned.
                for rel in (f'{case}-a', f'{case}-b'):
                    (self.repo / rel / '.python-version').write_text('3.13\n')
                git(self.repo, 'add', '-A')
                self.commit(self.repo, 'pin all')


    def test_a_python_found_here_while_queued_lets_the_work_tree_go(self):
        self.project()
        self.here_finds({})
        proc = self.start('run', '--', 'uv run python -c pass')
        self.wait_until(lambda: {'s3': '查不出 Python 版本：.'} in self.waiter_reasons(),
                        message='the unresolved reason')
        self.here_finds({'*': '3.13.1'})
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual(self.ran(), [('.', '3.13')])


class PrepareTests(PythonCase):
    def test_the_preparation_installs_the_extras_the_registered_commands_use(self):
        self.project(pin='3.13')
        self.project('nested', pin='3.12')  # a project of its own: its extras are not ours
        registry = {'full_suites': [
            {'command': 'uv run --extra test --group lint python -c pass', 'cwd': '.'},
            {'command': 'uv run --extra mine python -c pass', 'cwd': 'other'},
            {'command': 'uv run pytest --extra not-uvs', 'cwd': '.'},
            {'command': 'uv --offline run pytest --group not-uvs-either', 'cwd': '.'},
            {'command': 'uv run --script t.py --extra nor-this', 'cwd': '.'},
            {'command': 'uv run --project nested --group nested-only pytest', 'cwd': '.'},
            {'command': 'uv run --directory .. --group back-here pytest', 'cwd': 'nested'},
            {'command': 'uv run --all-extras --extra x python -c pass', 'cwd': 'nested'}],
            'affected': {'commands': {'.': 'uv run --group types pytest {tests}'}, 'map': []}}

        def sync_options(command):
            path = self.repo / '.suite-gate.json'
            if not path.exists() or path.read_text() != json.dumps(registry):
                path.write_text(json.dumps(registry))
                git(self.repo, 'add', '-A')
                self.commit(self.repo, f'registry {command}')
            (self.remotes / 's3/uv-calls.jsonl').unlink(missing_ok=True)
            self.run_there(command)
            [sync] = [c['args'] for c in self.uv_calls('s3') if c['args'][:1] == ['sync']]
            return sync[4:]
        # This run's own --extra is left to its `uv run`, unless it installs nothing.
        self.assertEqual(sync_options('uv run --extra dev python -c pass'),
                         ['--extra', 'mine', '--extra', 'test', '--group', 'back-here',
                          '--group', 'lint', '--group', 'types'])
        self.assertEqual(sync_options('uv run --no-sync --extra dev python -c pass'),
                         ['--extra', 'dev', '--extra', 'mine', '--extra', 'test',
                          '--group', 'back-here', '--group', 'lint', '--group', 'types'])
        # uv refuses --extra beside --all-extras: the one asking for all wins.
        registry['full_suites'].append({'command': 'uv run --all-extras --all-groups '
                                                   'python -c pass', 'cwd': '.'})
        self.assertEqual(sync_options('uv run --extra dev python -c pass # all'),
                         ['--all-extras', '--all-groups'])

    def test_extras_uv_refuses_together_fall_back_to_the_base_packages(self):
        self.project(pin='3.13')
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [
            {'command': 'uv run --extra a python -c pass', 'cwd': '.'},
            {'command': 'uv run --extra b python -c pass', 'cwd': '.'}]}))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registry')
        (self.remotes / 's3/sync-clash').touch()
        result = self.run_there('uv run python -c pass')
        self.assertIn('declares --extra a --extra b incompatible; installing the packages '
                      'without them', result.stderr)
        self.assertEqual([c['args'][4:] for c in self.uv_calls('s3') if c['args'][:1] == ['sync']],
                         [['--extra', 'a', '--extra', 'b'], []])
        # A run whose `uv run --no-sync` calls in this project need some of them gets those,
        # recorded for a run needing the same; one landing in another project adds nothing.
        self.project('tools', pin='3.13')
        sync_calls = len([c for c in self.uv_calls('s3') if c['args'][:1] == ['sync']])
        needs = ('uv run --no-sync --extra a python -c pass && '
                 'uv run --project . --no-sync --group lint python -c pass && '
                 'uv run --project tools --group other python -c pass')
        result = self.run_there(needs)
        self.assertIn('installing the packages with only --extra a --group lint',
                      result.stderr)
        again = self.run_there(needs + ' # again')
        self.assertIn('prepared already', again.stderr)
        self.run_there('uv run --no-sync --extra b python -c pass')
        syncs = [c['args'][4:] for c in self.uv_calls('s3') if c['args'][:1] == ['sync']]
        self.assertEqual(syncs[sync_calls:],
                         [['--extra', 'a', '--extra', 'b', '--group', 'lint'],
                          ['--extra', 'a', '--group', 'lint'],
                          ['--extra', 'a', '--extra', 'b'], ['--extra', 'b']])

    def test_a_no_sync_call_in_another_uv_project_keeps_the_run_here(self):
        self.project(pin='3.13')
        self.project('tools', pin='3.12')
        proc = self.start('run', '--', 'uv run --project tools --no-sync python -c pass')
        reason = ('its uv run --no-sync works in the uv project tools, which another host '
                  'would not have prepared')
        self.wait_until(lambda: {'s3': reason} in self.waiter_reasons(), message=reason)
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIsNone(self.records()[-1]['host'])
        self.assertEqual(self.ssh_calls(), [])

    def test_an_extra_that_cannot_be_installed_there_makes_the_next_host_be_tried(self):
        self.project(pin='3.13')
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [
            {'command': 'uv run --extra a python -c pass', 'cwd': '.'}]}))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registry')
        self.add_host('s4')
        self.brake_here(hosts=['s3', 's4'])
        (self.remotes / 's3/sync-extra-fail').touch()
        result = self.gate('run', '--', 'uv run python -c pass')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's4')
        self.assertIn('not running on s3: preparing . there failed', result.stderr)
        self.assertEqual(len(self.records()), 1)

    def test_a_python_already_there_is_used_and_a_repeat_reuses_the_preparation(self):
        self.project(pin='3.13')
        (self.remotes / 's3/pythons').write_text('3.13')
        first = self.run_there('uv run python -c pass # 1')
        self.assertEqual(self.ran(words=('python', 'install')), [])
        self.assertEqual(len(self.ran(words=('sync',))), 1)
        self.assertNotIn('prepared already', first.stderr)
        second = self.run_there('uv run python -c pass # 2')
        self.assertEqual(len(self.ran(words=('sync',))), 1, 'not installed again')
        self.assertIn('[s3 prepare] .: Python 3.13 and the packages of its uv.lock are '
                      'prepared already', second.stderr)
        self.assertEqual(self.ran(), [('.', '3.13'), ('.', '3.13')])

    def test_a_changed_version_or_lockfile_prepares_again(self):
        self.project(pin='3.13')
        self.run_there('uv run python -c pass # 1')
        (self.repo / '.python-version').write_text('3.12\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'older python')
        self.run_there('uv run python -c pass # 2')
        (self.repo / 'uv.lock').write_text('version = 1\n# changed\n')
        self.run_there('uv run python -c pass # 3')
        self.assertEqual(self.ran(words=('sync',)), [('.', '3.13'), ('.', '3.12'),
                                                     ('.', '3.12')])
        self.assertEqual(self.ran(words=('python', 'install')), [('.', '3.13'), ('.', '3.12')])
        self.assertEqual(self.ran(), [('.', '3.13'), ('.', '3.12'), ('.', '3.12')])

    def test_the_install_output_shows_while_it_runs_and_counts_in_the_preparation_limit(self):
        self.project(pin='3.13')
        (self.remotes / 's3/sync-wait').touch()
        proc = self.start('run', '--', 'uv run python -c pass # live')
        self.read_until(proc, 'stderr', '[s3 prepare] Installed Python 3.13')
        (self.remotes / 's3/sync-go').touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        # The same preparation past remote_prepare_seconds: not a test result, not used.
        (self.remotes / 's3/sync-go').unlink()
        (self.repo / '.python-version').write_text('3.12\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'older python')
        self.brake_here(remote_prepare_seconds=2)
        proc = self.start('run', '--', 'uv run python -c pass # limit')
        self.read_until(proc, 'stderr', 'preparing . there did not finish within 2s; this is '
                        'not a test result')
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIsNone(self.records()[-1]['host'])

    def test_a_failed_preparation_is_not_a_test_result_and_the_next_host_is_tried(self):
        for failing in ('install-fail', 'sync-fail'):
            with self.subTest(failing=failing):
                bad, good = f'a-{failing}', f'b-{failing}'
                self.add_host(bad)
                self.add_host(good)
                (self.remotes / bad / failing).touch()
                self.brake_here(hosts=[bad, good])
                if not (self.repo / 'uv.lock').exists():
                    self.project(pin='3.13')
                result = self.gate('run', '--', f'uv run python -c pass # {failing}')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.records()[-1]['host'], good)
                self.assertIn(f'not running on {bad}: preparing . there failed', result.stderr)
                self.assertIn('this is not a test result', result.stderr)
                self.assertEqual(len(self.records()), 1 + (failing == 'sync-fail'))
                self.assertEqual(self.ran(good), [('.', '3.13')])

    def test_a_project_away_from_the_directory_sent_is_not_prepared_but_still_pinned(self):
        self.project('svc', pin='3.12')
        (self.repo / 'docs').mkdir()
        (self.repo / 'docs/x.txt').write_text('x\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'docs')
        self.run_there('cd ../svc && uv run python -c pass', cwd=self.repo / 'docs')
        self.assertEqual(self.ran(words=('sync',)), [])
        self.assertEqual(self.ran(), [('svc', '3.12')])


class AdminAccountTests(PythonCase):
    def test_a_host_whose_account_is_uid_0_is_not_used_whatever_else_it_lacks(self):
        self.project(pin='3.13')
        self.host_tool('s3', 'id', 'echo 0')
        (self.repo / '.suite-gate.json').write_text(json.dumps(
            {'remote_checks': {'.': ['touch "$HOME/check-ran"; command -v no-such-tool']}}))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'needs a tool there')
        proc = self.start('run', '--', 'uv run python -c pass')
        self.wait_until(lambda: {'s3': '那台帳號是管理員'} in self.waiter_reasons(),
                        message='the admin reason')
        self.assertIn('not on s3: 那台帳號是管理員', self.gate('status').stdout)
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIsNone(self.records()[-1]['host'])
        self.assertEqual(self.uv_calls('s3'), [], 'nothing was prepared or run there')
        self.assertEqual(self.trees('s3'), [], 'nothing was sent there')
        self.assertFalse((self.remotes / 's3/home/check-ran').exists(),
                         'the project check did not run there')

    def test_a_host_without_a_uv_project_is_judged_by_its_account_too(self):
        self.host_tool('s3', 'id', 'echo 0')
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: {'s3': '那台帳號是管理員'} in self.waiter_reasons(),
                        message='the admin reason')
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIsNone(self.records()[-1]['host'])


if __name__ == '__main__':
    unittest.main()
