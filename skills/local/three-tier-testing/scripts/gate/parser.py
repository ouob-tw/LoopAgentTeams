"""Reading bun test, pytest and unittest output: failures, environment errors and the rerun plan."""

import json
import os
import re
import shlex
import threading
from pathlib import Path

from .config import command_dir
from .shell import (
    UV_VALUE, UnreadableShellInput, _simple_commands, _skip_options, _strip_assignments,
    _strip_launcher, _unwrap, split_commands)

FAILURE_BLOCK_BYTES = 64 * 1024
CUT_MARKER = '[... middle of this failure block cut ...]'
# Signs in a failed run on another host that the host lacks something (a program, a build of
# a package for its platform, the Python asked for) rather than the test failing: exit code
# 127, or a line of the output matching one of these. They only decide that the run is done
# again here; the run here decides the result.
ENV_EXIT = 127
ENV_SIGNS = [re.compile(pattern) for pattern in (
    # bash (English, Chinese locale), zsh
    r'command not found|指令找不到',
    # dash/sh/busybox: `sh: 1: cargo: not found`, also after a prefix (`[WebServer] /bin/sh: …`)
    r'(?:^|[\s\[(])(?:\S*/)?(?:sh|bash|dash|zsh|ksh|mksh|ash|busybox)(?:\[\d+\])?:\s.*\bnot found\b',
    # dash running a script: `./run.sh: 3: cargo: not found`
    r'^\S+:\s*\d+:\s*\S[^:]*:\s*not found\s*$',
    # uv: no build of a package for this platform or Python
    r"doesn't have a source distribution or wheel for the current platform",
    r'only has wheels with the following (?:Python|platform)',
    r'has no wheels with a matching (?:Python|platform)',
    # uv: the Python asked for is not there and cannot be downloaded
    r'No interpreter found for \S',  # `for Python 3.13`; older uv: `for CPython 3.13`
    r'No download found for request',
    # uv: the only Python it finds there cannot be used (s3-swy's /usr/bin/python3)
    r'Failed to inspect Python interpreter', )]
ENV_SIGN_LINES = 3  # matching lines kept for the gap and the messages
QUOTES = '\'"`‘“'  # a sign after one of these is quoted, not a program's own message
# A test runner's report of a failed assertion or raised exception (`AssertionError: ...`,
# `module.SomeError: ...`, pytest's `E   ...` lines): its words are the test's, not a program's.
TEST_PAYLOAD = re.compile(r'^(?:E\s|[\w.]*(?:Error|Exception|Failure)\b)')


def standalone(line, pattern):
    match = pattern.search(line)
    return bool(match) and not line[:1].isspace() and not TEST_PAYLOAD.match(line) and not any(
        q in line[:match.start()] for q in QUOTES)


# A run here that failed with the same signs (or whose directory could not be prepared) is an
# environment error: the tests did not run to a result, so its group is `not_run` with a note
# that starts with ENV_ERROR, and every place the gate shows the result says so instead of FAIL.
ENV_ERROR = '環境錯誤 (environment error)'
# The program a sign line names: zsh `command not found: vitest`; bash `bash: vitest: command
# not found` (`vitest：指令找不到` in a Chinese locale); dash `sh: 1: vitest: not found`.
MISSING_PROGRAM = [re.compile(r'command not found:\s*(\S+)'),
    re.compile(r'([^\s:：]+)\s*[:：]\s*(?:command not found|指令找不到|not found)')]
ENV_LINE_CAP = 1024 * 1024  # a longer line is looked at in pieces of this size


class EnvScan:
    """Looks for environment signs in a run's output line by line while it runs (lines are
    joined across chunks; a line longer than ENV_LINE_CAP is looked at in pieces)."""

    def __init__(self):
        self.lock = threading.Lock()  # a run here feeds it from its stdout and stderr pumps
        self.parts = {}
        self.found = []
        self.own = []  # the sign lines that are standalone(): a program's own message

    def add(self, key, chunk):
        with self.lock:
            if self._full():
                return
            *lines, rest = (self.parts.get(key, b'') + chunk).split(b'\n')
            for line in lines:
                self._line(line)
            if len(rest) > ENV_LINE_CAP:
                self._line(rest)
                rest = b''
            self.parts[key] = rest

    def _full(self):
        return len(self.found) >= ENV_SIGN_LINES and len(self.own) >= ENV_SIGN_LINES

    def _line(self, raw):
        if self._full():
            return
        line = ANSI.sub('', raw.decode(errors='replace')).rstrip()
        clean = line.strip()
        for pattern in ENV_SIGNS:
            match = pattern.search(clean)
            if match:
                shown = clean[max(0, match.start() - 120):match.end() + 80][:300]
                if len(self.found) < ENV_SIGN_LINES and shown not in self.found:
                    self.found.append(shown)
                if (len(self.own) < ENV_SIGN_LINES and shown not in self.own
                        and standalone(line, pattern)):
                    self.own.append(shown)
                return

    def signs(self, code, own_only=False):
        with self.lock:
            for key in list(self.parts):
                self._line(self.parts.pop(key))
            if own_only:
                return list(self.own)
            if not self.found and code == ENV_EXIT:
                return [f'exit {ENV_EXIT}']
            return list(self.found)


def missing_programs(signs):
    found = []
    for line in signs:
        for pattern in MISSING_PROGRAM:
            match = pattern.search(line)
            if match:
                if match.group(1) not in found:
                    found.append(match.group(1))
                break
    return found


def env_error(signs):
    return {'signs': list(signs), 'missing': missing_programs(signs)}


def env_error_text(error):
    missing = error.get('missing') or []
    what = (f"missing program {', '.join(missing)} (not found)" if missing
            else ' | '.join(error.get('signs') or []) or 'environment signs')
    if not missing and what == f'exit {ENV_EXIT}':
        what += ' (a program the command runs was not found)'
    if error.get('on_rerun'):
        return (f'{ENV_ERROR} on the failed-test rerun: {what}; the first run failed its tests '
                f"(exit {error.get('first_exit_code')})")
    return f'{ENV_ERROR}: {what}'


MISSING_TEXT = re.compile(r'missing program (.+?) \(not found\)')


def env_missing(groups):
    found = []
    for group in groups:
        note = group.get('not_run') if is_env_error(group) else group.get('rerun_blocked')
        if note:
            for names in MISSING_TEXT.findall(note):
                found += [n for n in names.split(', ') if n not in found]
    return found


def is_env_error(group):
    return str(group.get('not_run') or '').startswith(ENV_ERROR)


RERUN_MAX_FILES = 10      # more failed test files than this are not rerun
SCAN_MAX_FAILURES = 1000  # failures kept from one output; more could never be rerun
SCAN_MAX_LINE = 65536     # bytes of an unfinished line kept while it streams
# The runners whose output the rerun reads, by the name it reports them under.
RERUN_TOOLS = {'bun-test': 'bun test', 'unittest': 'unittest',
               'unittest-discover': 'unittest', 'pytest': 'pytest'}
SHELL_KEYWORDS = {'if', 'then', 'else', 'elif', 'fi', '!', '{', '}'}
# Commands known not to start a test runner: build tools, text and file commands.
NO_TEST_COMMANDS = {'vite', 'svelte-kit', 'svelte-check', 'tsc', 'printf', 'echo', 'grep',
                    'true', 'false', ':', 'exit', 'test', '[', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'cat'}
# Options that run a command in another directory (uv run, the test runners, package managers).
CWD_OPTIONS = {'-C', '--chdir', '--cwd', '--directory', '--project', '--prefix', '--dir', '--workspace', '-w'}
PYTEST_CONFIGS = ('pytest.ini', '.pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini')
PYTEST_STOP = re.compile(r'(?<![\w-])(?:-[a-wyzA-Z]*x\w*|--exitfirst|--maxfail|--sw|'
                         r'--stepwise\S*|--sw-skip)(?![\w-])')
ANSI = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')
BUN_FILE = re.compile(r'(\S+\.[cm]?[jt]sx?):')
# What a line of bun test, unittest or pytest output says; the first that matches decides.
LINES = [(kind, re.compile(pattern)) for kind, pattern in (
    ('bun_file', BUN_FILE.pattern),
    ('bun_start', r'bun test v\S+.*'),
    ('bun_failed_list', r'\d+ tests? failed:'),  # the closing list of failures
    ('bun_pass', r'\(pass\) .+?(?: \[([\d.]+)(m?s)\])?'),  # a very fast test has no time
    ('bun_fail', r'\(fail\) (.+?)(?: \[([\d.]+)(m?s)\])?'),
    ('bun_count', r' (\d+) (pass|fail|errors?)'),
    ('bun_skip', r' (\d+) (?:skip|todo)'),
    ('bun_done', r'Ran \d+ tests? across \d+ files?\. \[.*\]'),
    ('bun_bail', r'Bailed out after.*'),
    ('bun_unhandled', r'# Unhandled error between tests'),
    ('ut_fail', r'(FAIL|ERROR): (\S+) \(([^()\s]+)\)(?: .*)?'),
    ('ut_section', r'(?:FAIL|ERROR): \S+ \(.*\)'),  # a failure whose test cannot be named
    ('ut_ran', r'Ran \d+ tests? in [\d.]+s'),
    ('pt_durations', r'=+ slowest durations =+'),  # the header of --durations=0 only
    ('pt_root', r'rootdir: (.+?)(?:, (?:configfile|inifile|testpaths|plugins): .*)?'),
    ('pt_collect', r'_+ ERROR collecting .* _+'),
    ('pt_section', r'_+ .+ _+'),
    ('pt_stopped', r'!!!.*'),  # pytest's banner when a run stops early
    ('pt_failed', r'FAILED (\S+?)::(.+?)(?: - .*)?'),
    ('pt_error', r'ERROR (\S+?)(?:::(.+?))?(?: - .*)?'),
    ('pt_stats', r'(?:=+ )?(\d+ \w+(?:, \d+ \w+)*) in [\d.]+s(?: \([^)]*\))?(?: =+)?'),
)]
UT_END = re.compile(r'(?:OK|FAILED)(?: \((.*)\))?')
PT_DURATION = re.compile(r'([\d.]+)s (?:setup|call|teardown) +(\S.*)')
PT_WORDS = {'failed', 'passed', 'error', 'errors', 'skipped', 'xfailed', 'xpassed',
            'deselected', 'warning', 'warnings', 'rerun'}


def read_line(line):
    """(kind, match) of one output line without colour codes, by LINES; (None, None) for any other."""
    for kind, pattern in LINES:
        if m := pattern.fullmatch(line):
            return kind, m
    return None, None


class FailureBlocks:
    """Finds the failure blocks of bun test, pytest and unittest output, line by line: bun's
    lines since the last test result up to a `(fail)` line, pytest's `___ name ___` section,
    unittest's `FAIL:`/`ERROR:` section."""

    def __init__(self):
        self.blocks = []     # (first line number, [lines], cut, last line number)
        self.bun = []        # lines since the last bun test result
        self.open = None     # [first line number, lines, cut, kind, bytes, last line number]
        self.dropped = 0     # blocks past SCAN_MAX_FAILURES, not collected

    def _close(self):
        if self.open:
            if len(self.blocks) < SCAN_MAX_FAILURES:
                self.blocks.append((self.open[0], self.open[1], self.open[2], self.open[5]))
            else:
                self.dropped += 1
            self.open = None

    def _add(self, number, text):
        block = self.open
        block[1].append(text)
        block[4] += len(text.encode()) + 1
        block[5] = number
        keep = 1
        while block[4] > FAILURE_BLOCK_BYTES and len(block[1]) > 3:
            if not block[2]:
                keep = max(1, self._head_lines(block[1]))
                block[1].insert(keep, CUT_MARKER)
                block[4] += len(CUT_MARKER) + 1
                block[2] = True
            keep = max(1, self._head_lines(block[1]))
            gone = block[1].pop(keep + 1)
            block[4] -= len(gone.encode()) + 1

    @staticmethod
    def _head_lines(lines):
        size = 0
        for count, line in enumerate(lines):
            size += len(line.encode()) + 1
            if size > FAILURE_BLOCK_BYTES // 4:
                return count
        return len(lines)

    def feed(self, number, text):
        plain = ANSI.sub('', text)
        kind, _ = read_line(plain)
        section = {'pt_collect': 'pytest', 'pt_section': 'pytest',
                   'ut_fail': 'unittest', 'ut_section': 'unittest'}.get(kind)
        if self.open:
            ends = (section == 'pytest' or plain.startswith('===') if self.open[3] == 'pytest'
                    else kind == 'ut_ran' or len(plain) >= 20 and not plain.strip('='))
            if not ends:
                self._add(number, text)
                return
            self._close()
        if section:
            self.open = [number, [text], False, section, len(text.encode()) + 1, number]
        elif kind == 'bun_fail':
            if len(self.blocks) < SCAN_MAX_FAILURES:
                self.blocks.append((number - len(self.bun), self.bun + [text], False, number))
            else:
                self.dropped += 1
            self.bun = []
        elif kind == 'bun_pass' or BUN_FILE.match(plain):
            self.bun = []
        else:
            self.bun.append(text)
            while len(self.bun) > 1 and sum(len(x.encode()) + 1 for x in self.bun) > FAILURE_BLOCK_BYTES:
                del self.bun[0]

    def finish(self):
        self._close()
        return self.blocks


class TestScan:
    """What a run's output says about its tests, read while it streams: failures by file, the
    runners' own counts, skips and times. rerun_plan() decides on it. A handler per read_line() kind."""

    def __init__(self):
        self.lock = threading.Lock()  # the stdout and stderr pumps feed it from two threads
        self.partial = {}
        self.bun_file = {}
        self.bun_list = {}  # in bun's closing list of the failures already shown
        self.ut_ran = {}
        self.failures = []
        self.skipped = 0  # tests the runners' own summaries report as not run
        self.overflow = False
        self.summaries = dict.fromkeys(('bun test', 'unittest', 'pytest'), 0)
        self.counted = dict.fromkeys(('bun test', 'unittest', 'pytest'), 0)
        self.problems = []
        self.roots = []
        self.checkout = None  # a run sent away: (its checkout there, this work tree)
        self.bun_seconds = {}
        self.bun_results = self.bun_counted = 0  # result lines under a file, summaries pass + fail
        self.pt_durations = {}
        self.pt_seconds = {}
        self.bun_started = self.bun_parallel = self.bun_passes = False
        self.bun_seen = set()  # files bun printed a result header for

    def add(self, key, chunk):
        *lines, rest = (self.partial.get(key, b'') + chunk).split(b'\n')
        self.partial[key] = rest[-SCAN_MAX_LINE:]
        with self.lock:
            for line in lines:
                self._line(key, line)

    def finish(self):
        for key, rest in list(self.partial.items()):
            if rest:
                self._line(key, rest)
        self.partial = {}

    def unfinished(self, named=()):
        if not self.bun_started:
            return [], 'only bun test output shows which test files had not finished'
        if not self.bun_passes:
            return [], ('bun printed only failed tests (as it does when an AI agent runs it), '
                        'so its output does not show which test files had not finished')
        if not self.bun_parallel:
            running = sorted({f for f in self.bun_file.values() if f})
            return running, 'the file bun was running'
        left = [t for t in named if os.path.normpath(t) not in self.bun_seen]
        if left:
            return left, ('named in the command but printed no result; in a parallel run a '
                          'file that printed some may not have finished either')
        return [], 'a parallel bun run does not show which test files had not finished'

    def _problem(self, why):
        if why not in self.problems:
            self.problems.append(why)

    def file_seconds(self, cwd, root=None, pytest=False):
        parts = [('pytest', self.pt_seconds)] if pytest else []
        if self.bun_results and self.bun_results == self.bun_counted:
            parts.append(('bun test', self.bun_seconds))
        real_root = root and os.path.realpath(root)
        times = {}
        for tool, by_file in parts:
            for where, seconds in by_file.items():
                path = real_root and failure_file(tool, where, self, None, cwd)
                rel = path and os.path.relpath(os.path.realpath(path), real_root)
                name = rel if rel and not rel.startswith('..') else where
                times[name] = times.get(name, 0) + seconds
        return {path: round(seconds, 3)
                for path, seconds in sorted(times.items(), key=lambda item: -item[1])}

    def _bun_time(self, key, value, unit):
        path = self.bun_file.get(key)
        if not path:
            return
        self.bun_results += 1
        if value is not None:
            seconds = float(value) / (1000 if unit == 'ms' else 1)
            self.bun_seconds[path] = self.bun_seconds.get(path, 0) + seconds

    def _fail(self, tool, where, name):
        if len(self.failures) < SCAN_MAX_FAILURES:
            self.failures.append((tool, where, name))
        else:
            self.overflow = True

    def _line(self, key, raw):
        line = ANSI.sub('', raw.decode(errors='replace')).rstrip('\r')
        if self.ut_ran.get(key) and line.strip():
            self.ut_ran[key] = False
            if m := UT_END.fullmatch(line):
                self.summaries['unittest'] += 1
                counts = dict(part.strip().rsplit('=', 1) for part in (m[1] or '').split(',')
                              if '=' in part)
                self.skipped += int(counts.get('skipped', 0)) if counts.get('skipped', '0').isdigit() else 0
                self.counted['unittest'] += sum(
                    int(counts.get(k, 0)) for k in ('failures', 'errors', 'unexpected successes'))
                return
        if self.pt_durations.get(key):
            if m := PT_DURATION.fullmatch(line):
                path = m[2].split('::')[0]
                self.pt_seconds[path] = self.pt_seconds.get(path, 0) + float(m[1])
                return
            if line.startswith('='):
                self.pt_durations[key] = False
        kind, m = read_line(line)
        if handle := getattr(self, f'_{kind}', None) if kind else None:
            handle(key, m)

    def _bun_file(self, key, m):
        self.bun_file[key] = m[1]
        self.bun_list[key] = False
        self.bun_seen.add(os.path.normpath(m[1]))

    def _bun_start(self, key, m):
        self.bun_started = True
        self.bun_parallel = self.bun_parallel or 'PARALLEL' in m[0]

    def _bun_failed_list(self, key, m):
        self.bun_list[key] = True

    def _bun_pass(self, key, m):
        self.bun_passes = True
        self._bun_time(key, m[1], m[2])

    def _bun_fail(self, key, m):
        if self.bun_list.get(key):
            # A repeat of a failure shown under its file: only one never shown is kept,
            # with no file, so the rerun is not trusted with it.
            if not any(f[0] == 'bun test' and f[2] == m[1] for f in self.failures):
                self._fail('bun test', None, m[1])
            return
        self._fail('bun test', self.bun_file.get(key), m[1])
        self._bun_time(key, m[2], m[3])

    def _bun_count(self, key, m):
        self.bun_list[key] = False
        if m[2] in ('pass', 'fail'):
            self.bun_counted += int(m[1])
        if m[2] == 'fail':
            self.counted['bun test'] += int(m[1])
        elif m[2] != 'pass' and int(m[1]):
            self._problem('bun test reported an error outside the tests')

    def _bun_skip(self, key, m):
        self.skipped += int(m[1])

    def _bun_done(self, key, m):
        self.summaries['bun test'] += 1
        self.bun_file[key] = None
        self.bun_list[key] = False

    def _bun_bail(self, key, m):
        self._problem('bun test stopped at the first failure (--bail)')

    def _bun_unhandled(self, key, m):
        self._problem('bun test reported an error outside a test, such as a test file '
                      'that failed to load')

    def _ut_fail(self, key, m):
        if m[3].startswith('unittest.'):
            self._problem(f'unittest could not load {m[2]}')
        else:
            self._fail('unittest', m[3], m[2])

    def _ut_ran(self, key, m):
        self.ut_ran[key] = True

    def _pt_durations(self, key, m):
        self.pt_durations[key] = True

    def _pt_root(self, key, m):
        self.roots.append(m[1])

    def _pt_collect(self, key, m):
        self._problem('pytest could not collect every test file')

    def _pt_stopped(self, key, m):
        self._problem('pytest stopped after the first failures' if 'stopping after' in m[0]
                      else f"pytest was interrupted ({m[0].strip('! ')})")

    def _pt_failed(self, key, m):
        self._fail('pytest', m[1], m[2])

    def _pt_error(self, key, m):
        if m[2] is None:
            self._problem(f'pytest could not collect {m[1]}')
        else:
            self._fail('pytest', m[1], m[2])

    def _pt_stats(self, key, m):
        parts = [part.split() for part in m[1].split(', ')]
        if not all(word in PT_WORDS for _, word in parts):
            return
        self.summaries['pytest'] += 1
        for count, word in parts:
            if word in ('failed', 'error', 'errors'):
                self.counted['pytest'] += int(count)
            elif word == 'skipped':
                self.skipped += int(count)


DURATIONS_0 = re.compile(r'(?<!\S)--durations(?:=|\s+)0(?!\S)')


def pytest_durations_0(argv, cwd):
    text = argv[0] if len(argv) == 1 else shlex.join(argv)
    if DURATIONS_0.search(text):
        return True
    runs = test_runs(text, cwd)
    return not isinstance(runs, str) and any(
        runner == 'pytest' and DURATIONS_0.search(shlex.join(args)) for runner, args in runs)


def package_scripts(cwd):
    try:
        scripts = json.loads((Path(cwd) / 'package.json').read_text()).get('scripts')
    except (OSError, ValueError, AttributeError):
        return None
    return scripts if isinstance(scripts, dict) else None


def _runner_form(words):
    words = _strip_assignments(words)
    if words[:2] == ['uv', 'run']:
        i = _skip_options(words, 2, UV_VALUE)
        if any(w.split('=', 1)[0] in CWD_OPTIONS for w in words[2:i]):
            return None
        words = words[i:]
    if not words or any(w.split('=', 1)[0] in CWD_OPTIONS for w in words):
        return None
    head = os.path.basename(words[0])
    if not (head == 'bun' and words[1:2] == ['test'] or head == 'pytest'
            or head.startswith('python') and words[1:2] == ['-m']
            and words[2:3] in (['unittest'], ['pytest'])):
        return None
    return _unwrap(words)


def _bun_script(words):
    if words[:2] != ['bun', 'run'] or len(words) < 3 or words[2].startswith('-'):
        return None
    extra = words[3:]
    return words[2], extra[1:] if extra[:1] == ['--'] else extra


def test_runs(command, cwd, depth=0):
    if any(c in command for c in '$`'):
        return 'the command expands variables or substitutions, which the gate cannot follow'
    try:
        found = _simple_commands(command)
    except ValueError:
        return 'the command cannot be read'
    if not found:
        return 'the command runs nothing'
    if any(heredocs or level for _, _, heredocs, _, level in found) \
            or any(sep != '&&' for *_, sep, _ in found[:-1]) \
            or found[-1][3] not in ('\n', ';') \
            or depth == 0 and len(found) > 1 \
            or any(_bun_script(words) is None for words, *_ in found[:-1]):
        return ('the rerun trusts only a single test command (bun test, bun run <script>, '
                'pytest, python -m unittest or pytest, optionally after uv run), and this '
                'command is more than that')
    runs = []
    for words, *_ in found[:-1]:
        inner = script_test_runs(_bun_script(words), cwd, depth)
        if isinstance(inner, str):
            return inner
        runs += inner
    words = found[-1][0]
    script = _bun_script(_strip_assignments(words))
    if script is None:
        run = _runner_form(words)
        if run is None:
            return (f'`{shlex.join(words)}` is not a test command the rerun trusts (bun '
                    'test, bun run <script>, pytest, python -m unittest or pytest, '
                    'optionally after uv run), or it changes directory')
        return runs + [run]
    inner = script_test_runs(script, cwd, depth)
    if isinstance(inner, str):
        return inner
    if not inner:
        return f'the package.json script `{script[0]}` runs no test the rerun trusts'
    return runs + inner


def script_test_runs(script, cwd, depth):
    name, extra = script
    scripts = package_scripts(cwd) or {}
    body = scripts.get(name)
    if depth >= 5 or not isinstance(body, str):
        return f'cannot read the package.json script `{name}`'
    if f'post{name}' in scripts:
        return f'the package.json script `post{name}` runs after `{name}`'
    runs = []
    if f'pre{name}' in scripts:
        runs = script_test_runs((f'pre{name}', []), cwd, depth + 1)
        if isinstance(runs, str):
            return runs
    text = ' '.join([body, *map(shlex.quote, extra)])
    inner = test_runs(text, cwd, depth + 1)
    if isinstance(inner, str):
        if may_run_tests(text, cwd, depth + 1):
            return (f'the package.json script `{name}` may run tests the gate cannot list '
                    f'({inner})')
        inner = []
    return runs + inner


def _plain_words(words):
    while words and words[0] in SHELL_KEYWORDS:
        words = words[1:]
    words = _strip_assignments(words)
    while words and (inner := _strip_launcher(words)) is not None:
        words = inner
    return words


def may_run_tests(text, cwd, depth):
    if depth > 5 or any(s in text for s in ('$(', '`', '<(', '>(')):
        return True
    try:
        commands = split_commands(text)
    except UnreadableShellInput:
        return True
    scripts = package_scripts(cwd) or {}
    for words in map(_plain_words, commands):
        if not words or words[0] in NO_TEST_COMMANDS:
            continue
        script = _bun_script(words)
        if script is None or not isinstance(scripts.get(script[0]), str):
            return True
        name, extra = script
        bodies = [scripts.get(n) for n in (f'pre{name}', f'post{name}') if n in scripts]
        if any(not isinstance(b, str) or may_run_tests(b, cwd, depth + 1) for b in bodies) \
                or may_run_tests(' '.join([scripts[name], *map(shlex.quote, extra)]), cwd, depth + 1):
            return True
    return False


def template_runs(command, cwd):
    try:
        commands = split_commands(command)
    except UnreadableShellInput:
        return 'the command cannot be read'
    runs = []
    for words in map(_plain_words, commands):
        if not words:
            continue
        script = _bun_script(words)
        if script:
            inner = script_test_runs(script, cwd, 0)
            if isinstance(inner, str):
                return inner
            runs += inner
            continue
        run = _unwrap(words)
        if run and run[0] not in RERUN_TOOLS:
            return f'the gate cannot read the output of {run[0]}'
        if run:
            runs.append(run)
        elif may_run_tests(shlex.join(words), cwd, 1):
            return f'`{shlex.join(words)}` may run tests the gate cannot list'
    return runs or 'the command runs no bun test, unittest or pytest'


def _short_flags(word, values):
    if not word.startswith('-') or word.startswith('--') or not word[1:].isalpha():
        return ''
    flags = word[1:]
    cut = next((i for i, c in enumerate(flags) if c in values), None)
    return flags if cut is None else flags[:cut]


def fail_fast(runner, args, cwd):
    names = [w.split('=', 1)[0] for w in args]
    if runner == 'bun-test':
        try:
            bunfig = (Path(cwd) / 'bunfig.toml').read_text()
        except OSError:
            bunfig = ''
        return '--bail' in names or re.search(r'(?m)^\s*bail\s*=', bunfig) is not None
    if runner in ('unittest', 'unittest-discover'):
        return '--failfast' in names or any('f' in _short_flags(w, 'kpst') for w in args)
    if any(n in ('--exitfirst', '--maxfail', '--sw', '--stepwise', '--sw-skip',
                 '--stepwise-skip') for n in names) \
            or any('x' in _short_flags(w, 'rkmpconW') for w in args) \
            or PYTEST_STOP.search(os.environ.get('PYTEST_ADDOPTS', '')):
        return True
    for directory in (Path(cwd), *Path(cwd).parents):
        for name in PYTEST_CONFIGS:
            try:
                text = (directory / name).read_text()
            except OSError:
                continue
            if 'addopts' in text and PYTEST_STOP.search(text):
                return True
        if (directory / '.git').exists():
            break
    return False


def unittest_bases(runs, cwd):
    bases = []
    for runner, args in runs:
        if runner == 'unittest':
            bases.append(Path(cwd))
        elif runner == 'unittest-discover':
            found, positional, i = {}, [], 0
            while i < len(args):
                word = args[i]
                name, _, value = word.partition('=')
                if name in ('-s', '--start-directory', '-t', '--top-level-directory', '-p', '--pattern', '-k'):
                    if not value and i + 1 < len(args):
                        i += 1
                        value = args[i]
                    found[name.lstrip('-')[0]] = value
                elif not word.startswith('-'):
                    positional.append(word)
                i += 1
            start = found.get('s') or (positional[0] if positional else '.')
            top = found.get('t') or (positional[2] if len(positional) > 2 else None)
            bases.append(Path(cwd) / (top or start))
    return bases


def sent_root(root, checkout):
    """The directory here that a rootdir printed by a run sent away stands for, or None: only
    the checkout that run was sent to maps to this work tree, and no other path there does."""
    there, here = checkout
    if not there or not os.path.isabs(root):
        return None
    rel = os.path.relpath(root, there)
    return None if rel == '..' or rel.startswith('../') else os.path.join(here, rel)


def failure_file(tool, where, scan, runs, cwd):
    """The test file a failure names, or None."""
    return next(iter(failure_files(tool, where, scan, runs, cwd)), None)


def failure_files(tool, where, scan, runs, cwd):
    """The files that could be the one a failure names, the one taken first."""
    if where is None:
        return []
    if tool == 'unittest':
        parts = where.split('.')
        candidates = [Path(base, *parts[:k - 1], parts[k - 1] + '.py')
                      for base in unittest_bases(runs, cwd) for k in range(len(parts), 0, -1)]
    elif tool == 'pytest':  # node ids are relative to the rootdir pytest printed
        roots = scan.roots
        if scan.checkout:
            roots = [r for r in (sent_root(r, scan.checkout) for r in roots) if r]
        candidates = ([Path(cwd, root, where) for root in roots] if scan.roots
                      else [Path(cwd) / where])
    else:
        candidates = [Path(cwd) / where]
    found = [p for p in candidates if p.is_file()]
    own = Path(cwd) / where
    if tool == 'pytest' and scan.checkout and found and own.is_file():
        # An outer `pytest -q` prints no rootdir, so every printed one may be a nested run's.
        found.append(own)
    return found


def rerun_plan(scan, tools, cwd, root, commands):
    if isinstance(tools, str):
        return tools
    stopper = next((runner for runner, args in tools if fail_fast(runner, args, cwd)), None)
    if stopper:
        return f'{RERUN_TOOLS[stopper]} is set to stop at the first failure'
    if scan.problems:
        return scan.problems[0]
    used = {RERUN_TOOLS[runner] for runner, _ in tools}
    for tool in sorted(used):
        needed = sum(1 for runner, _ in tools if RERUN_TOOLS[runner] == tool)
        if scan.summaries[tool] < needed:
            return f'no complete {tool} summary line, so the tests did not all finish'
    if scan.overflow:
        return f'more than {SCAN_MAX_FAILURES} tests failed'
    for tool in sorted(used):
        named = sum(1 for t, _, _ in scan.failures if t == tool)
        if named != scan.counted[tool]:
            return (f'{tool} counted {scan.counted[tool]} failure(s) but named {named}, so not '
                    'every failure is traced to a test')
    if not scan.failures:
        return 'no test failed, so a step other than the tests failed'
    real_root, names = os.path.realpath(root), {}
    for tool, where, name in scan.failures:
        found = failure_files(tool, where, scan, tools, cwd)
        # A run sent away prints roots that cannot be told apart (a test that runs pytest
        # itself shows its header), so different files are not guessed between.
        others = {os.path.realpath(p): p for p in found} if scan.checkout else {}
        if len(others) > 1:
            either = ' or '.join(os.path.relpath(p, real_root) for p in others)
            return f'the failure of {name} could be either of {either}'
        path = found[0] if found else None
        rel = path and os.path.relpath(os.path.realpath(path), real_root)
        if rel is None or rel.startswith('..'):
            return f'the failure of {name} cannot be traced to a test file in the repository'
        names.setdefault(rel, [])
        if name not in names[rel]:
            names[rel].append(name)
    if len(names) > RERUN_MAX_FILES:
        return f'{len(names)} test files failed, more than {RERUN_MAX_FILES}'
    groups = {}
    for path in names:
        directory = command_dir(path, commands)
        if directory is None:
            return f'no affected.commands directory holds {path}'
        groups.setdefault(directory, []).append(path)
    return groups, names


def env_error_only(summary):
    groups = summary.get('groups') or []
    failing = [g for g in groups if g.get('exit_code') != 0]
    return (not summary.get('passed') and not summary.get('interrupted')
            and not summary.get('content_changed') and bool(failing)
            and all(is_env_error(g) for g in failing))
