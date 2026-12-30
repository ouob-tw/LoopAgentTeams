"""PreToolUse executable, project I/O, and client installation contracts."""

import json
import os
import shlex
import shutil
import statistics
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
HOOK = SCRIPTS / 'suite-gate-hook.py'
LEGACY = SCRIPTS / 'suite-gate.py'
PYTHON = shutil.which('python3')


def payload(command, cwd):
    return json.dumps({'hook_event_name': 'PreToolUse', 'tool_name': 'Bash',
                       'tool_input': {'command': command}, 'cwd': str(cwd)})


class HookTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='suite-gate-hook-')
        self.addCleanup(temporary.cleanup)
        self.repo = Path(temporary.name)
        env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
        env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)
        subprocess.run(['git', 'init', '-q', str(self.repo)], env=env, check=True,
                       capture_output=True, timeout=10)
        self.cwd = self.repo / 'nested'
        self.cwd.mkdir()

    def registry(self, *patterns, **extra):
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'suites': list(patterns), **extra,
        }))

    def run_hook(self, text, *, legacy=False):
        command = [PYTHON, str(LEGACY), 'hook'] if legacy else [PYTHON, str(HOOK)]
        return subprocess.run(command, input=text, text=True, capture_output=True,
                              cwd=self.cwd, timeout=10)

    def test_known_safe_command_bypasses_project_matching(self):
        self.registry('git status')
        result = self.run_hook(payload('git status', self.cwd), legacy=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def probe(self, text):
        """Observe project file accesses and imports while running the real entry point."""
        code = r"""
import contextlib
import json
import os
import pathlib
import runpy
import sys

script, repo = sys.argv[1:]
sys.path.insert(0, str(pathlib.Path(script).parent))
accesses = []
entries_seen = []
real_stat, real_scandir = os.stat, os.scandir

def stat(path, *args, **kwargs):
    if not isinstance(path, int) and pathlib.Path(path).name == '.git':
        accesses.append(['stat', os.fspath(path)])
    return real_stat(path, *args, **kwargs)

@contextlib.contextmanager
def scan(path):
    with real_scandir(path) as entries:
        def counted():
            for entry in entries:
                if pathlib.Path(path).name == '.suite-gate.d':
                    entries_seen.append(entry.name)
                yield entry
        yield counted()

def audit(event, args):
    if event in {'open', 'os.scandir'} and isinstance(args[0], str):
        path = os.path.abspath(args[0])
        if path.startswith(repo + os.sep):
            accesses.append([event, path])
    if event == 'subprocess.Popen':
        accesses.append([event, args[0]])

os.stat = stat
os.scandir = scan
sys.addaudithook(audit)
try:
    runpy.run_path(script, run_name='__main__')
except SystemExit as exit:
    print(json.dumps({'code': exit.code, 'accesses': accesses, 'entries': entries_seen,
                      'gate_imported': 'gate.hook' in sys.modules}))
"""
        result = subprocess.run([PYTHON, '-c', code, str(HOOK), str(self.repo)], input=text,
                                text=True, capture_output=True, cwd=self.cwd, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout), result.stderr

    def test_safe_literal_forms_skip_project_io_and_gate_imports(self):
        for command in (
            'git status --porcelain=v1', 'git diff --stat HEAD', 'git log --oneline',
            'git branch --list topic', 'git rev-parse --show-toplevel', 'git show HEAD',
            'git ls-files -z', 'git ls-tree -r HEAD', 'git rev-list --count HEAD',
            'git remote -v', "find . -name '*.py' -type f", 'find . -maxdepth 1 -print',
            "ls -lah 'a b'", 'cat -- -file', 'head -n 2 file', 'tail -n 2 file',
            'pwd -P', "echo 'pytest; ./verify && `verify` | $(verify)'",
            r"""printf '%s\n' 'test suite'""", 'wc -l file', 'stat -c "%s" file',
            'basename /tmp/file', 'dirname /tmp/file', 'realpath -m missing',
            'readlink -f path', 'date -u +%F', 'uname -m', 'whoami', 'id -u',
            'mkdir -p directory', 'cp -a src dst', 'mv -n src dst', 'touch file',
            "rg -n 'pytest' .", "grep -E -- '-exec' file",
            'gh issue view 1145 --repo org/project', 'gh issue list --limit 5',
            'gh pr view 1 --json number', 'gh pr list --state open', 'gh pr diff 1',
            'gh pr checks 1 --required', 'hcom list --json', 'hcom events --last 2',
            'hcom who foo', 'hcom term foo --clean', 'hcom status',
        ):
            with self.subTest(command=command):
                observation, stderr = self.probe(payload(command, self.cwd))
                self.assertEqual(observation, {'code': 0, 'accesses': [], 'entries': [],
                                               'gate_imported': False})
                self.assertEqual(stderr, '')

    def test_unproven_forms_consult_registered_patterns(self):
        commands = (
            './verify', 'scripts/verify', '/tmp/git status', './git status',
            'find . -name suite -exec verify {} +', "find . '-execdir' verify {} ';'",
            "find . -ok verify {} ';'", "find . -okdir verify {} ';'",
            'find . -exe verify {} +', 'find . -future-action verify',
            'find . -delete', 'find . -fprint target', 'git -c core.pager=verify status',
            'git --config-env=core.pager=CMD log', 'git --exec-path=/tmp status',
            'git diff --ext-diff', 'git show --textconv HEAD', 'git branch new',
            'git branch -d topic', 'git branch -- --list topic',
            'git remote set-url origin nowhere', 'git status --future',
            'git status --help', 'git status -h', 'git log --help', 'git show --help',
            'rg --pre=verify needle .', 'rg --pre verify needle .',
            'gh pr view 1 --web', 'gh issue view --we 1', 'gh pr merge 1',
            'hcom term inject foo verify', 'hcom term debug on', 'hcom events sub --on-hit verify',
            'hcom send @foo --unknown verify', 'printf -v variable %s text',
            "hcom send @foo --intent inform -- 'pytest && find -exec'",
            'date --set 2026-12-30', 'date 12301200',
            'MODE=1 git status', 'git status > output', 'git status <<< text',
            'git status && echo ok', 'git status | cat', 'git status; echo ok',
            'git status\necho ok', 'git status &', 'echo "$(verify)"', 'echo `verify`',
            'echo <(verify)', 'rg needle {--pre,verify}', 'rg needle "$OPTION"',
            'rg needle =verify',
        )
        for command in commands:
            with self.subTest(command=command):
                self.registry(command)
                observation, stderr = self.probe(payload(command, self.cwd))
                self.assertEqual(observation['code'], 2, stderr)
                self.assertEqual(observation['accesses'],
                                 [['stat', str(self.cwd / '.git')],
                                  ['stat', str(self.repo / '.git')],
                                  ['open', str(self.repo / '.suite-gate.json')],
                                  ['os.scandir', str(self.repo / '.suite-gate.d')]])

    def test_unknown_shell_syntax_does_not_take_fast_path(self):
        self.registry('*verify*')
        for command in ('rg needle --p[r]e=verify', 'echo "unterminated'):
            with self.subTest(command=command):
                observation, _ = self.probe(payload(command, self.cwd))
                self.assertIn(['open', str(self.repo / '.suite-gate.json')], observation['accesses'])

    def test_quoted_runner_name_remains_text_on_full_matching_path(self):
        self.registry('*verify*')
        for command in ("echo 'pytest; ./verify' > out", "rg --hidden 'find . -exec verify' | cat",
                        "hcom send @foo --intent inform -- 'pytest; ./verify'"):
            with self.subTest(command=command):
                result = self.run_hook(payload(command, self.cwd))
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_map_only_in_split_files_uses_affected_guidance_without_opening_them(self):
        # A linked worktree has a .git file. Its contents are not needed for discovery.
        linked = self.cwd / 'linked'
        linked.mkdir()
        (linked / '.git').write_text('gitdir: /not-needed\n')
        (linked / '.suite-gate.json').write_text(json.dumps({
            'suites': ['./verify'], 'integration_branch': 'dev',
        }))
        split = linked / '.suite-gate.d'
        split.mkdir()
        for filename in ('one.json', 'two.json'):
            (split / filename).write_text('invalid JSON, deliberately never read')
        observation, stderr = self.probe(payload('./verify', linked))
        self.assertEqual(observation['code'], 2, stderr)
        self.assertEqual(observation['accesses'], [
            ['stat', str(linked / '.git')],
            ['open', str(linked / '.suite-gate.json')],
            ['os.scandir', str(split)],
        ])
        self.assertEqual(len(observation['entries']), 1)
        self.assertIn('affected-test map', stderr)
        self.assertIn('affected --purpose pre-merge', stderr)
        self.assertIn("run --reason '<why the full suite is needed>' -- ./verify", stderr)

    def test_missing_registry_keeps_builtin_detection(self):
        observation, stderr = self.probe(payload('pytest', self.cwd))
        self.assertEqual(observation['code'], 2, stderr)
        self.assertIn('full test suite outside the suite gate', stderr)
        self.assertEqual(observation['accesses'].count(
            ['open', str(self.repo / '.suite-gate.json')]), 1)

    def test_inline_map_skips_split_directory_scan(self):
        self.registry('./verify', affected={'map': [{'paths': ['app.py'], 'tests': ['test_app.py']}]})
        observation, stderr = self.probe(payload('./verify', self.cwd))
        self.assertEqual(observation['code'], 2, stderr)
        self.assertIn('affected-test map', stderr)
        self.assertEqual(observation['accesses'], [
            ['stat', str(self.cwd / '.git')],
            ['stat', str(self.repo / '.git')],
            ['open', str(self.repo / '.suite-gate.json')],
        ])

    def test_invalid_or_missing_input_exits_cleanly(self):
        for text in ('', '  ', '{', 'null', '[]', '{}', '{"tool_input": null}',
                     '{"tool_input":{}}', payload('   ', self.cwd),
                     payload(100, self.cwd), payload([], self.cwd)):
            with self.subTest(text=text):
                result = self.run_hook(text)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_codex_argv_and_legacy_entry_still_block_registered_wrappers(self):
        self.registry('./verify')
        command = ['bash', '-lc', './verify']
        direct = self.run_hook(payload(command, self.cwd))
        legacy = self.run_hook(payload(command, self.cwd), legacy=True)
        self.assertEqual(direct.returncode, 2, direct.stderr)
        self.assertEqual((legacy.returncode, legacy.stderr), (2, direct.stderr))

    def test_install_updates_and_uninstalls_both_clients_in_isolation(self):
        scripts = self.repo / 'skill with spaces' / 'scripts'
        shutil.copytree(SCRIPTS, scripts, ignore=shutil.ignore_patterns('__pycache__'))
        unrelated = {'matcher': 'Read', 'hooks': [{'type': 'command', 'command': 'other'}]}
        for client in ('claude', 'codex'):
            with self.subTest(client=client):
                home = self.repo / client
                home.mkdir()
                settings = home / ('settings.json' if client == 'claude' else 'hooks.json')
                option = ['--claude-settings', str(settings)] if client == 'claude' else [
                    '--codex-home', str(home)]
                original = {'hooks': {'PreToolUse': [unrelated, {
                    'matcher': 'OldMatcher', 'hooks': [{
                        'type': 'command', 'command': "uv run --no-project python '/old copy/suite-gate.py' hook",
                    }],
                }]}}
                settings.write_text(json.dumps(original))

                def configure(action):
                    result = subprocess.run([PYTHON, str(scripts / LEGACY.name), action,
                                             '--client', client, *option],
                                            cwd=self.cwd, text=True, capture_output=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return result.stdout

                configure('install')
                updated = json.loads(settings.read_text())
                other, installed = updated['hooks']['PreToolUse']
                self.assertEqual(other, unrelated)
                self.assertEqual(installed['matcher'], 'Bash')
                [handler] = installed['hooks']
                argv = shlex.split(handler['command'])
                self.assertEqual(argv, ['python3', str(scripts / HOOK.name)])
                real = subprocess.run(argv, input=payload('git status', self.cwd), cwd=self.cwd,
                                      capture_output=True, text=True, timeout=10)
                self.assertEqual(real.returncode, 0, real.stderr)
                self.assertIn('No changes', configure('install'))
                configure('uninstall')
                self.assertEqual(json.loads(settings.read_text()),
                                 {'hooks': {'PreToolUse': [unrelated]}})

    # The wall-clock threshold belongs in a dedicated run, outside parallel suites.
    @unittest.skipUnless(os.environ.get('SUITE_GATE_HOOK_BENCHMARK') == '1',
                         'set SUITE_GATE_HOOK_BENCHMARK=1 for the dedicated timing run')
    def test_direct_git_status_median_is_at_most_35_ms(self):
        text = payload('git status', SCRIPTS.parents[3])
        warmup = self.run_hook(text)
        self.assertEqual(warmup.returncode, 0, warmup.stderr)
        results = []
        for _ in range(5):
            started = time.perf_counter()
            result = self.run_hook(text)
            results.append((time.perf_counter() - started) * 1000)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        median = statistics.median(results)
        print(f'\nDirect git status hook median {median:.2f} ms, samples '
              + ', '.join(f'{item:.2f}' for item in results), flush=True)
        self.assertLessEqual(median, 35.0)
