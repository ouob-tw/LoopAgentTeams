"""Reading shell text: its commands, and whether they run a full test suite."""

import fnmatch
import os
import re
import shlex

from .common import SCRIPT
from .config import load_registry

OPERATORS = ('<<<', '&&', '||', ';;', '|&', '>>', '<<-', '<<', '&>', '>&', '<&', '>|',
             ';', '&', '|', '(', ')', '<', '>', '\n')
REDIRECTS = {'<<<', '>>', '<<-', '<<', '&>', '>&', '<&', '>|', '<', '>'}
SHELLS = {'sh', 'bash', 'zsh', 'dash'}
HEREDOCS = {'<<', '<<-'}
# Per runner: options that take a separate value, and options that narrow the run.
RUNNERS = {'pytest': {'value': {'-n', '-p', '-c', '-o', '--tb', '--maxfail', '--durations', '--rootdir',
                  '--basetemp', '-W', '--junitxml', '--cov', '--cov-report', '--log-level',
                  '--ignore', '--ignore-glob', '--confcutdir', '--timeout', '--dist',
                  '--import-mode', '--capture', '-r'},
        'filter': {'-k', '-m', '--deselect', '--lf', '--last-failed'},
    }, 'unittest': {'value': set(), 'filter': {'-k'}},
    'unittest-discover': {'value': {'-s', '--start-directory', '-t', '--top-level-directory'},
                          'filter': {'-k', '-p', '--pattern'}},
    'bun-test': {'value': {'--timeout', '--preload', '--rerun-each', '--coverage-reporter',
                           '--coverage-dir', '--reporter', '--reporter-outfile'},
                 'filter': {'-t', '--test-name-pattern'}},
    'vitest': {'value': {'-c', '--config', '--reporter', '--pool', '--dir', '-r', '--root',
                         '--environment', '--project', '--outputFile', '--mode'},
               'filter': {'-t', '--testNamePattern', '--shard'}},
    'jest': {'value': {'-c', '--config', '--reporters', '--maxWorkers', '-w', '--rootDir',
                       '--outputFile', '--testTimeout'},
             'filter': {'-t', '--testNamePattern', '--testPathPattern', '--testPathPatterns',
                        '--selectProjects', '--findRelatedTests', '-o', '--onlyChanged'}},
    'playwright': {'value': {'-c', '--config', '--project', '-j', '--workers', '--reporter',
                             '--retries', '--timeout', '--output', '--repeat-each'},
                   'filter': {'-g', '--grep', '--grep-invert', '--shard', '--only-changed', '--last-failed'}},
    'go': {'value': {'-count', '-timeout', '-p', '-parallel', '-tags', '-coverprofile', '-cpu',
                     '-o', '-exec', '-covermode', '-coverpkg', '-shuffle'},
           'filter': {'-run', '-skip', '-bench'}},
    'cargo': {'value': {'--features', '-F', '--target', '--manifest-path', '-j', '--jobs',
                        '--profile', '--color', '-Z'},
              'filter': {'-p', '--package', '--test', '--bin', '--example', '--bench', '--lib',
                         '--doc', '--bins', '--tests', '--examples', '--benches', '--exact', '--skip'}},
    # npm/pnpm/yarn/bun run test: extra arguments go to the project's own runner.
    'script': {'value': {'--workspace', '-w', '--prefix', '-C', '--dir'},
               'filter': {'--filter', '-F', '-t', '--testNamePattern', '-g', '--grep'}}, }
UV_VALUE = {'--with', '--with-requirements', '--python', '-p', '--project', '--directory',
            '--package', '--extra', '--group', '--env-file', '--index', '--default-index',
            '--with-editable', '--only-group', '--no-group', '--cache-dir', '-w',
            '--config-file', '--color', '--python-preference', '--index-url', '-i',
            '--extra-index-url', '--find-links', '-f', '--index-strategy', '--keyring-provider',
            '--resolution', '--prerelease', '--exclude-newer', '--link-mode',
            '--upgrade-package', '-P', '--reinstall-package', '--refresh-package',
            '--no-binary-package', '--no-build-package', '--config-setting', '-C',
            '--allow-insecure-host', '--python-platform', '--no-extra'}
WRAP_VALUE = {'timeout': {'-s', '--signal', '-k', '--kill-after'}, 'nice': {'-n'},
              'env': {'-u', '--unset', '-C', '--chdir'}}


def _operator_at(text, i):
    return next((op for op in OPERATORS if text.startswith(op, i)), None)


def _tokens(text):
    """(value, is_operator, start, end) for each word and operator of shell text.

    Quotes and backslashes are removed from word values; `#` at the start of a word
    begins a comment up to the end of the line. Each heredoc body (`<<EOF` up to the
    `EOF` line) follows its line's newline as one token ((body as written, expands),
    None, start, end); expands is False when the delimiter is quoted (`<<'EOF'`).
    ValueError on an unclosed quote.
    """
    tokens, pending, i, n = [], [], 0, len(text)
    while i < n:
        if text[i] in ' \t\r':
            i += 1
        elif text.startswith('\\\n', i):
            i += 2
        elif text[i] == '#':
            end = text.find('\n', i)
            i = n if end < 0 else end
        elif _operator_at(text, i):
            op = _operator_at(text, i)
            tokens.append((op, True, i, i + len(op)))
            i += len(op)
            if op == '\n' and pending:
                i = _heredoc_bodies(text, i, pending, tokens)
        else:
            start, value = i, []
            while i < n and text[i] not in ' \t\r' and not _operator_at(text, i):
                c = text[i]
                if c == '\\':
                    if text[i + 1:i + 2] != '\n':
                        value.append(text[i + 1:i + 2])
                    i += 2
                elif c == "'":
                    end = text.find("'", i + 1)
                    if end < 0:
                        raise ValueError('unclosed quote')
                    value.append(text[i + 1:end])
                    i = end + 1
                elif c == '"':
                    i += 1
                    while i < n and text[i] != '"':
                        if text[i] == '\\' and text[i + 1:i + 2] in ('"', '\\', '$', '`'):
                            i += 1
                        value.append(text[i])
                        i += 1
                    if i >= n:
                        raise ValueError('unclosed quote')
                    i += 1
                else:
                    value.append(c)
                    i += 1
            if tokens and tokens[-1][1] and tokens[-1][0] in HEREDOCS:
                pending.append((''.join(value), tokens[-1][0] == '<<-',
                                not any(c in text[start:i] for c in '\'"\\')))
            tokens.append((''.join(value), False, start, i))
    return tokens


def _heredoc_bodies(text, i, pending, tokens):
    for delimiter, strip_tabs, expands in pending:
        start = i
        while i < len(text):
            end = text.find('\n', i)
            end = len(text) if end < 0 else end
            line = text[i:end]
            if (line.lstrip('\t') if strip_tabs else line) == delimiter:
                tokens.append(((text[start:i], expands), None, start, i))
                i = min(end + 1, len(text))
                break
            i = end + 1
        else:
            tokens.append(((text[start:], expands), None, start, len(text)))
            i = len(text)
    pending.clear()
    return i


def _simple_commands(text):
    """(words, spans, heredocs, sep, depth) for each simple command, without opening `sh -c`.

    Redirections (`2>&1`, `> out`) are dropped with their target; spans are each word's
    (start, end) in text; heredocs are the (body, expands, stdin, start, end) of the
    command's `<<` redirections, stdin False for another descriptor (`3<<EOF`) or when a
    later `<` replaces it; sep is the
    operator that ends the command (`|`, `;`, `\\n`, ...) and depth how many parentheses it
    is nested in. ValueError on an unclosed quote.
    """
    commands, words, spans, heredocs = [], [], [], []
    waiting = []  # [heredocs, stdin] of commands whose bodies follow the line
    drop_next, depth = False, 0
    for value, is_operator, start, end in _tokens(text) + [('\n', True, len(text), len(text))]:
        if is_operator is None:
            if waiting:
                target, stdin = waiting.pop(0)
                target.append((value[0], value[1], stdin, start, end))
        elif is_operator and value in REDIRECTS:
            fd = None
            if words and words[-1].isdigit() and spans[-1][1] == start:
                fd = words.pop()  # the file descriptor of `2>`
                spans.pop()
            if value in HEREDOCS:
                waiting.append([heredocs, fd in (None, '0')])
            elif value in ('<', '<&') and fd in (None, '0'):
                for entry in waiting:
                    entry[1] = entry[1] and entry[0] is not heredocs
            drop_next = True
        elif is_operator:
            if words:
                commands.append((words, spans, heredocs, value, depth))
            words, spans, heredocs, drop_next = [], [], [], False
            depth = depth + 1 if value == '(' else max(depth - (value == ')'), 0)
        elif drop_next:
            drop_next = False
        else:
            words.append(value)
            spans.append((start, end))
    return commands


def split_commands(command):
    """Simple commands a shell string runs, as word lists.

    `sh -c '...'` and text fed to a shell's stdin (`bash <<EOF`, `cat <<EOF | bash`,
    `echo '...' | sh`) are opened up; a heredoc fed to any other command (`cat > f <<EOF`)
    runs only its `$(...)` when the delimiter is unquoted. `$G` is read as G's
    suite-gate.py path when an earlier command of the string assigns it. Newlines separate
    commands, redirections (`2>&1`, `> out`) are dropped with their target, and `#` at the
    start of a word starts a comment up to the end of the line.
    """
    try:
        found = _simple_commands(command)
    except ValueError:
        found = [(command.split(), [], [], '\n', 0)]
    commands, piped = [], []
    for words, (_, _, heredocs, sep, _) in zip(_gate_variables(found), found):
        stdin = _stdin_heredoc(heredocs) or piped
        commands += _open_shell(words, heredocs, stdin)
        piped = _piped_text(words, stdin) if sep in ('|', '|&') else []
    return commands


def _stdin_heredoc(heredocs):
    return [heredoc for heredoc in heredocs if heredoc[2]][-1:]


class UnreadableShellInput(ValueError):
    """Text the shell runs that the hook does not read: piped echo/printf text with a `%d`
    or `%b` form or an escape other than `\\n`, or a heredoc substitution with an unclosed
    quote or a backtick pair holding a backslash. The command counts as a full suite."""


def _piped_text(words, stdin):
    words = _strip_assignments(words)
    head = os.path.basename(words[0]) if words else ''
    if head in ('echo', 'printf'):
        args = words[1:]
        while head == 'echo' and args and args[0].startswith('-'):
            args = args[1:]
        form = ' '.join(args) if head == 'echo' else args[0] if args else ''
        if re.search(r'\\[^n]|%[^s%]', form) or head == 'echo' and form.endswith('\\'):
            return [(None, True, True, 0, 0)]
        text = form if head == 'echo' else _printf(form, args[1:])
        return [(text.replace('\\n', '\n'), True, True, 0, 0)]
    if head == 'cat' and all(word.startswith('-') for word in words[1:]):
        return stdin
    return []


def _printf(form, args):
    args, out = list(args), []
    while True:
        taken = []

        def fill(match):
            if match.group() == '%%':
                return '%'
            taken.append(1)
            return args.pop(0) if args else ''
        out.append(re.sub(r'%%|%s', fill, form))
        if not args or not taken:
            return ''.join(out)


def _gate_variables(commands):
    known, resolved, after = {}, [], None
    for words, _, _, sep, depth in commands:
        if words and not _strip_assignments(words) and not depth \
                and sep not in ('|', '|&', '&') and after not in ('|', '|&'):
            for word in words:
                name, value = word.split('=', 1)
                if os.path.basename(value) == SCRIPT.name:
                    known[name] = value
                else:
                    known.pop(name, None)
        resolved.append([next((value for name, value in known.items()
                               if word in (f'${name}', f'${{{name}}}')), word)
                         for word in words])
        after = sep
    return resolved


# Commands that never run their arguments: a test command in them is only text.
TEXT_COMMANDS = {'echo', 'printf', 'gh', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'head',
                 'tail', 'wc', 'less', 'jq', 'tee'}
TEXT_SUBCOMMANDS = {'hcom': {'send'}, 'git': {'commit', 'log', 'grep', 'show'}}


def _carries_text(words):
    words = _strip_assignments(words)
    head = os.path.basename(words[0]) if words else ''
    return head in TEXT_COMMANDS or words[1:2] in [[sub] for sub in TEXT_SUBCOMMANDS.get(head, ())]


def _reads_stdin_script(words):
    words = _strip_assignments(words)
    while words and (inner := _strip_launcher(words)) is not None:
        words = inner
    if not words or os.path.basename(words[0]) not in SHELLS:
        return False
    i = _skip_options(words, 1, {'-o', '-O'})
    return i == len(words) or words[i] == '/dev/stdin' or any(
        word.startswith('-') and not word.startswith('--') and 's' in word[1:]
        for word in words[1:i])


def _shell_body_index(words):
    skip = len(words) - len(_strip_assignments(words))
    rest = words[skip:]
    if rest and os.path.basename(rest[0]) in SHELLS:
        for i, word in enumerate(rest[1:], 1):
            if word == '-c' or (word.startswith('-') and not word.startswith('--')
                                and 'c' in word[1:]):
                return skip + i + 1 if i + 1 < len(rest) else None
    return None


def _open_shell(words, heredocs=(), stdin=()):
    index = _shell_body_index(words)
    if index is not None:
        opened = split_commands(words[index])
    elif _reads_stdin_script(words):
        if any(body is None for body, *_ in stdin):
            raise UnreadableShellInput('unreadable text piped into a shell')
        opened = [inner for body, *_ in stdin for inner in split_commands(body)]
    else:
        opened = [words]
    # The shell runs the `$(...)` and backticks of an unquoted heredoc before the command
    # reads it, whatever quotes surround them in the body.
    return opened + [inner for body, expands, *_ in heredocs if expands
                     for text in _substitutions(body) for inner in split_commands(text)]


def _substitutions(text):
    found, i = [], 0
    while i < len(text):
        end = _substitution(text, i, found)
        if end is not None:
            i = end + 1
        else:
            i += 2 if text[i] == '\\' else 1
    return found


def _substitution(text, i, found):
    if text.startswith('$(', i):
        end = _substitution_end(text, i + 2, found)
        found.append(text[i + 2:end])
        return end
    if text[i] == '`':
        end = text.find('`', i + 1)
        end = len(text) if end < 0 else end
        if '\\' in text[i + 1:end]:
            raise UnreadableShellInput('escapes in a heredoc backtick substitution')
        found.append(text[i + 1:end])
        return end
    return None


def _substitution_end(text, i, found):
    depth = 1
    while i < len(text):
        c = text[i]
        if c == '\\':
            i += 2
            continue
        if (end := _substitution(text, i, found)) is not None:
            i = end
        elif c == "'":
            i = text.find("'", i + 1)
            if i < 0:
                raise UnreadableShellInput('unclosed quote in a heredoc substitution')
        elif c == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                if (end := _substitution(text, i, found)) is not None:
                    i = end
                elif text[i] == '\\':
                    i += 1
                i += 1
            if i >= len(text):
                raise UnreadableShellInput('unclosed quote in a heredoc substitution')
        elif c == '(':
            depth += 1
        elif c == ')':
            depth -= 1
            if not depth:
                return i
        i += 1
    return len(text)


def _strip_assignments(words):
    i = 0
    while i < len(words) and '=' in words[i] and not words[i].startswith('-') \
            and words[i].split('=', 1)[0].replace('_', 'a').isalnum():
        i += 1
    return words[i:]


def _skip_options(words, start, value_options):
    i = start
    while i < len(words) and words[i].startswith('-'):
        if words[i] == '--':
            return i + 1
        if words[i] in value_options:
            i += 1
        i += 1
    return i


def _strip_launcher(words):
    head = os.path.basename(words[0])
    if head not in WRAP_VALUE and head not in ('time', 'command', 'exec', 'xvfb-run'):
        return None
    i = _skip_options(words, 1, WRAP_VALUE.get(head, set()))
    if head == 'timeout' and i < len(words):
        i += 1  # the duration
    return _strip_assignments(words[i:])


def _unwrap(words):
    words = _strip_assignments(words)
    while words:
        head = os.path.basename(words[0])
        if (inner := _strip_launcher(words)) is not None:
            words = inner
        elif head == 'uv' and words[1:2] == ['run']:
            words = words[_skip_options(words, 2, UV_VALUE):]
        elif head in ('poetry', 'pipenv', 'pdm', 'hatch', 'rye') and words[1:2] == ['run']:
            words = words[_skip_options(words, 2, set()):]
        elif head in ('npx', 'bunx', 'pnpx'):
            words = words[_skip_options(words, 1, {'-p', '--package'}):]
        elif head in ('pnpm', 'npm') and words[1:2] in (['exec'], ['dlx']):
            words = words[_skip_options(words, 2, set()):]
        elif head.startswith('python') and len(words) > 2 and words[1] == '-m':
            module = words[2]
            if module == 'pytest':
                return 'pytest', words[3:]
            if module == 'unittest':
                if words[3:4] == ['discover']:
                    return 'unittest-discover', words[4:]
                return 'unittest', words[3:]
            return None
        else:
            break
    if not words:
        return None
    head, rest = os.path.basename(words[0]), words[1:]
    if head in ('pytest', 'py.test'):
        return 'pytest', rest
    if head == 'jest':
        return 'jest', rest
    if head == 'vitest':
        return 'vitest', rest[1:] if rest[:1] in (['run'], ['watch']) else rest
    if head == 'playwright' and rest[:1] == ['test']:
        return 'playwright', rest[1:]
    if head == 'bun' and rest[:1] == ['test']:
        return 'bun-test', rest[1:]
    if head == 'go' and rest[:1] == ['test']:
        return 'go', rest[1:]
    if head == 'cargo' and rest[:1] == ['test']:
        return 'cargo', rest[1:]
    if head in ('npm', 'pnpm', 'yarn', 'bun'):
        i = _skip_options(words, 1, RUNNERS['script']['value'])
        via_run = words[i:i + 1] == ['run']
        i += via_run
        if words[i:i + 1] in (['test'], ['t']) and (head != 'bun' or via_run):
            return 'script', [w for w in words[1:i] if w != 'run'] + words[i + 1:]
    return None


def _is_targeted(runner, args):
    rules = RUNNERS[runner]
    positional = 0
    i = 0
    while i < len(args):
        word = args[i]
        if word == '--':
            i += 1
            continue
        if word.startswith('-') and word != '-':
            name = word.split('=', 1)[0]
            if name in rules['filter'] or (len(name) > 2 and not name.startswith('--')
                                           and name[:2] in rules['filter']):
                return True
            if name in rules['value'] and '=' not in word:
                i += 1
        else:
            positional += 1
            if runner == 'go' and (word == './...' or word.endswith('/...')
                                   and word.count('/') == 1):
                pass
            elif runner == 'unittest-discover' and positional == 1:
                pass  # the start directory; a second positional is the pattern
            else:
                return True
        i += 1
    return False


# Options without a value that may stand before a test path, by runner; with RUNNERS' `value` they
# tell an option's value from a path. Runners that take no list of test files are left out.
PLAIN_FLAGS = {
    'pytest': {'--strict-markers', '--strict-config', '--no-header', '--no-summary', '--exitfirst', '--verbose',
               '--quiet', '--no-cov', '--showlocals', '--disable-warnings', '--disable-pytest-warnings',
               '--cache-clear', '--cov-append', '--cov-branch', '--runxfail', '--full-trace', '--setup-show',
               '--doctest-modules', '--ff', '--failed-first', '--nf', '--new-first', '--strict'},
    'unittest': {'--verbose', '--quiet', '--failfast', '--buffer', '--catch', '--locals'},
    'bun-test': {'--bail', '--coverage', '--only', '--todo', '--parallel'},
    'vitest': {'--run', '--coverage', '--no-coverage'},
    'jest': {'--ci', '--coverage', '--runInBand', '-i', '--silent', '--verbose', '--passWithNoTests', '--no-cache'}}
SHORT_FLAGS = {'pytest': 'qvxsl', 'unittest': 'qvfbc'}
# Short pytest options with a value, which may follow in the same word: `-ra`, `-n4`, `-qn 4`.
PYTEST_VALUE = re.compile(r'-[qvxsl]*[rnpcoWmk](.*)', re.S)
MOVES = ('--directory', '--cwd', '--chdir', '-C')  # a launcher that runs the tests elsewhere


def affected_template(command):
    """(folder below the suite's, command template) that runs only the test files put in `{tests}`,
    from a full-suite command: its launcher and options stay, the paths it names go. None when that
    cannot be told for sure, so the suite needs an affected_command of its own."""
    try:
        found = _simple_commands(command)
        # A redirection or a comment would take the test paths put behind it.
        if len(found) != 1 or len(split_commands(command)) != 1 or '{tests}' in command \
                or any(token[1] for token in _tokens(command)) or command[found[0][1][-1][1]:].strip():
            return None
    except (UnreadableShellInput, ValueError):
        return None
    words, spans = found[0][0], found[0][1]
    unwrapped = _unwrap(words)
    if unwrapped is None:
        return None
    runner, args = unwrapped
    first = len(words) - len(args)
    discover = runner == 'unittest-discover'
    rules = RUNNERS[runner]
    runner = 'unittest' if discover else runner
    if runner not in PLAIN_FLAGS or words[first:] != args \
            or any(word.split('=', 1)[0] in MOVES for word in words[:first]) \
            or runner == 'vitest' and (words[first - 1] == 'watch' or args[:1] and args[0] in (
                'bench', 'related', 'list', 'dev', 'init')):
        return None
    drop, folders, i = ([first - 1] if discover else []), {}, first
    while i < len(words):
        word, name = words[i], words[i].split('=', 1)[0]
        if word == '--':
            return None
        if discover and name in ('-s', '--start-directory', '-t', '--top-level-directory', '-p', '--pattern'):
            drop.append(i)
            if '=' not in word:
                i += 1
                drop.append(i)
            if i < len(words) and name not in ('-p', '--pattern'):
                folders['top' if 't' in name.strip('-')[:1] else 'start'] = words[i].split('=', 1)[-1]
        elif runner == 'pytest' and (short := PYTEST_VALUE.fullmatch(word)):
            i += not short[1]
        elif name in rules['value']:
            # The source of `--cov` may be left out.
            i += '=' not in word and not (name == '--cov' and words[i + 1:i + 2] and words[i + 1].startswith('-'))
        elif name in rules['filter'] or not word.startswith('--') and word[:2] in rules['filter'] \
                or discover and word[:2] in ('-s', '-t'):
            return None
        elif word.startswith('-') and word != '-':
            known = name in PLAIN_FLAGS[runner] or '=' in word or re.fullmatch(
                f"-[{SHORT_FLAGS.get(runner, '-')}]+", word)
            if not known and i + 1 < len(words) and not words[i + 1].startswith('-'):
                return None  # the next word may be its value or a path
        else:
            drop.append(i)
            if discover:
                folders.setdefault('start', word)
        i += 1
    if any(set('$`') & set(command[spans[d][0]:spans[d][1]]) for d in drop if d < len(spans)):
        return None  # a variable may hold options
    folder = folders.get('top', folders.get('start', '.'))
    if not re.fullmatch(r'[\w./-]+', folder) or folder.startswith('/') or '..' in folder.split('/') \
            or folder.strip('./') and any('/' in word and not word.startswith('/') for word in words[:first]):
        return None
    # Straight behind the runner: at the end, `--cov` or another option would take the first path.
    at = spans[first - 1 - discover][1]
    text = command
    for index in sorted((d for d in drop if d < len(spans)), reverse=True):
        start, end = spans[index][0], spans[index][1]
        text = text[:start].rstrip() + text[end:]
    # Jest reads a path as a pattern, in which `[id].test.ts` would not find its own file.
    return folder, text[:at] + (' --runTestsByPath' if runner == 'jest' else '') + ' {tests}' + text[at:].rstrip()


def _normalize_words(words):
    return ' '.join(words)


def is_full_suite(command, cwd='.', registry=None):
    """True when a shell command runs a full suite.

    With a registry that lists `suites`, only those patterns (fnmatch, whitespace
    normalized) count; otherwise a known test runner with no file, path or filter
    argument counts as full, and so does text piped into a shell that cannot be rendered
    (`printf '%b' ... | sh`). The arguments of echo, printf, hcom send and gh are text, not
    commands. Pass `registry` to skip reading it from cwd.
    """
    if registry is None:
        registry = load_registry(cwd) or {}
    patterns = registry.get('suites') if isinstance(registry, dict) else None
    try:
        commands = split_commands(command)
    except UnreadableShellInput:
        return True
    if isinstance(patterns, list) and patterns:
        matched = _matches_patterns(commands, patterns)
        # A registry with an error lacks patterns: the known runners count as well then.
        if matched or not registry.get('config_error'):
            return matched
    for words in (words for words in commands if not _carries_text(words)):
        found = _unwrap(words)
        if found and not _is_targeted(*found):
            return True
    return False


def _matches_patterns(commands, patterns):
    runs = [words for words in commands if not _carries_text(words)]
    normalized = [p for p in (_normalize_pattern(p) for p in patterns if isinstance(p, str))
                  if p]
    # A command that only carries text (echo, hcom send) counts only for a pattern that
    # names its first word, not for one whose leading wildcard takes the text in.
    named = [p for p in normalized if p[0] not in '*?[']
    candidates = [(_normalize_words(_strip_assignments(w)),
                   named if _carries_text(w) else normalized) for w in commands]
    candidates.append((_normalize_words([w for c in runs for w in c]), normalized))
    candidates.append((_normalize_words([w for c in commands for w in c]), named))
    return any(fnmatch.fnmatchcase(c, p) for c, found in candidates for p in found)


def _normalize_pattern(pattern):
    try:
        return _normalize_words([w for c in split_commands(pattern) for w in c])
    except UnreadableShellInput:  # one such pattern must not make every command look unreadable
        return _normalize_words(pattern.split())


def normalize_command(argv):
    if len(argv) == 1:
        return argv[0].strip()
    return shlex.join(argv)


def required_absolute_paths(argv):
    """Literal executable and environment paths that must exist off-host as written."""
    try:
        text = argv[0] if len(argv) == 1 else shlex.join(argv)
        commands = [words for words, *_ in _simple_commands(text)] + split_commands(text)
    except (UnreadableShellInput, ValueError):
        return []
    paths = []
    for words in commands:
        command = _strip_assignments(words)
        assignments = words[:len(words) - len(command)]
        while command:
            head = os.path.basename(command[0])
            paths.append(command[0])
            if (body := _shell_body_index(command)) is not None:
                paths.extend(required_absolute_paths([command[body]]))
                break
            if head == 'env':
                env_words = command[1:]
                i = 0
                while i < len(env_words) and env_words[i].startswith('-'):
                    if env_words[i] in ('-C', '--chdir') and i + 1 < len(env_words):
                        assignments.append('ENV_CHDIR=' + env_words[i + 1])
                        i += 2
                    elif env_words[i].startswith(('--chdir=', '-C=')):
                        assignments.append('ENV_CHDIR=' + env_words[i].split('=', 1)[1])
                        i += 1
                    elif env_words[i] in ('-u', '--unset'):
                        i += 2
                    else:
                        i += 1
                env_words = env_words[i:]
                command = _strip_assignments(env_words)
                assignments += env_words[:len(env_words) - len(command)]
            elif (inner := _strip_launcher(command)) is not None:
                command = inner
            else:
                break
        for word in assignments:
            value = word.split('=', 1)[1]
            paths.extend([value] if '://' in value else value.split(':'))
    # Absolute paths are passed unchanged even if they name something inside the local
    # checkout. Paths with shell expansions cannot be checked before the command runs.
    return list(dict.fromkeys(path for path in paths
                              if path.startswith('/') and not re.search(r"[$`*?\[{:]", path)))
