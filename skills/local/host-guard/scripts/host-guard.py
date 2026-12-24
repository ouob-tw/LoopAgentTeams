#!/usr/bin/env python3
"""PreToolUse hook that keeps agents from starving a shared host.

Rules, for Claude Code (Bash, Grep, Glob, Read, Write, Edit, NotebookEdit) and Codex (Bash):
- reading a secret file is blocked: a command (cat, grep, sed, python -c ...), Claude's Read
  or Edit, or a content Grep that would print .env, .env.* (not templates such as
  .env.example), *.env or a file under .keys/; so are recursive greps that would reach one and
  printing variables after loading one. load-env.py loads values without printing them.
  Client and service config files that hold keys (~/.codex/auth.json, ~/.claude.json,
  ~/cliproxyapi/auths/ ..., more through config.json `secret_paths`) are blocked the same way;
- whole-disk scans: find / du / grep -r / rg / fd / tree / ls -R rooted at /, /mnt,
  /media or a configured extra root are blocked;
- CPU load generators (busy loops, stress, stress-ng, sysbench cpu, yes > /dev/null)
  must run on a limited set of cores via taskset, systemd-run or cpulimit;
- an unquoted heredoc whose body holds `...` or $(...) is blocked: the shell runs those
  commands while writing what was meant as text (a brief, a message);
- rm / trash-put / trash / gio trash is blocked when a path ends in a substitution that
  deletes the parent folder if it comes out empty, or when it targets a folder of agent
  conversation records or state (or a folder above one);
- `bunx skills add` from a LoopAgentTeams checkout is blocked: its install script installs
  only skills whose full suite passed for their current content;
- a test runner (bun test, pytest, vitest, cargo test) must run under a memory limit and a
  timeout: a runaway test can take all the memory of the host;
- pkill -f and killall are blocked: they reach every process that matches, including the
  caller's own shell, other agents and live services. Kill by PID instead;
- changing HOME or HCOM_DIR does not disconnect a test command from live Herdr panes.
  Block destructive hcom/Herdr commands in that environment and raw copies of the live DB;
- going around `vm` borrowing of host VMs (the vm skill) is blocked: docker power actions on
  a listed VM container, writes to the vm state files under $VM_HOME (default ~/vm, also
  through Claude's file tools), VM power schedules (systemd, at, crontab), docker run with
  /dev/kvm, docker create with /dev/kvm except by the machine's borrower, the vm user-only
  flags, any path into the old ~/vm-busi folder, and starting an Android emulator directly
  (`emulator -avd NAME`, `emulator @NAME`, the SDK's qemu-system-* engine); over ssh to
  another vm host (hosts.index.json): docker, emulator or adb against what vm manages there,
  -L/-R/-W/-J forwards to or onto its vm ports, and any -D through it.
"""
import argparse
import collections
import copy
import difflib
import fnmatch
import functools
import glob
import ipaddress
import itertools
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path

SCRIPT = Path(__file__).resolve()
DEFAULT_ROOTS = ('/', '/mnt', '/media')
SCRIPT_MAX_BYTES = 256 * 1024

# A command word at the start of a shell command (after ; && | ( ` a quote or a newline),
# optionally behind wrappers such as sudo or timeout; args run to the end of that command.
WRAPPERS = r'(?:(?:sudo|nice|ionice|env|xargs|exec|command|timeout\s+\S+)\s+(?:-\S+\s+)*)*'
SCAN = re.compile(r'(?:^|[;&|(`\'"\n])\s*' + WRAPPERS
                  + r'(?P<tool>find|bfs|fd|fdfind|du|rg|grep|tree|ls)\b(?P<args>[^;&|\n\'"`)]*)')
LOAD = re.compile(r'while\s+(?::|true)\s*;\s*do\s*:?\s*;?\s*done'
                  r'|(?:^|[\s;&|(`\'"])(?:stress-ng|stress)\s[^;&|\n]*?'
                  r'(?:--cpu\b|-c\s|--matrix\b|--all\b|--sequential\b)'
                  r'|\bsysbench\b[^;&|\n]*\bcpu\b'
                  r'|(?:^|[\s;&|(`\'"])yes(?:\s[^;&|\n]*)?>\s*/dev/null')
LIMIT = re.compile(r'\btaskset\b|\bcpulimit\b|\bsystemd-run\b[^\n]*(?:AllowedCPUs|CPUQuota)=')
TASKSET_LIST = re.compile(r'\btaskset\s+(?:-\S*c\S*\s+|--cpu-list\s+)(?P<list>[\d,\-]+)')
# A test runner at the start of a shell command, behind any of the wrappers people put there.
# Anchored so that `grep pytest` or `uv pip install pytest` are not test runs.
FLAGS = r'(?:-\S+(?:\s+[^-\s;&|]\S*)??\s+)*'
TEST_START = r'(?:^|[;&|(`\'"\n])\s*'
RUN_WRAPPERS = (r'(?:\w+=\S*\s+'
                r'|(?:sudo|nice|ionice|env|exec|command|xargs)\s+(?:-\S+\s+(?:\d+\s+)?)*'
                r'|time\s+(?:-\S+\s+)*'
                r'|timeout\s+(?:-\S+\s+(?:[\d.]\S*\s+(?=[\d.]))?)*\S+\s+'
                r'|systemd-run\s+(?:-\S+(?:\s+\w+=\S+)?\s+)*)*')
SHELL = r'(?:[\w./~-]*/)?(?:ba|z|da)?sh\s+(?:-\S+\s+)*'
TEST_RUN = re.compile(
    TEST_START
    + r'(?P<prefix>' + RUN_WRAPPERS + r'(?:' + SHELL + r'-\w*c\s+[\'"]\s*' + RUN_WRAPPERS + r')*)'
    r'(?:uv\s+run\s+' + FLAGS + r')?'
    r'(?:bunx\s+|bun\s+x\s+|npx\s+|python3?\s+-m\s+)?'
    r'(?:[\w./~-]*/)?'
    r'(?:bun\s+' + FLAGS + r'(?:run\s+' + FLAGS + r')?test[\w:-]*'
    r'|pytest|py\.test|vitest'
    r'|cargo\s+(?:\+\S+\s+)?' + FLAGS + r'test)'
    r'(?=[\s;&|)\'"`]|$)')
MEMORY_CAP = re.compile(r'\bsystemd-run\s(?:.*\s)?(?:-p\s*|--property[=\s])MemoryMax=\d')
TIME_CAP = re.compile(r'(?:^|\s)timeout\s+(?:-\S+\s+(?:[\d.]\S*\s+(?=[\d.]))?)*'
                      r'(?!0*\.?0*[smhd]?\s)(?:\d|\.\d)')
# A shell at the start of a command, so `echo bash -c 'pytest'` stays text.
SHELL_BEFORE = re.compile(r'(?:^|[;&|(`\n])\s*' + RUN_WRAPPERS + SHELL + r'$')
DEFAULT_TEST_MEMORY = '40G'
# Heredoc bodies and quoted text are data (messages, prompts), except a script after `-c`.
HEREDOC = re.compile(r'<<-?\s*([\'"]?)([A-Za-z_]\w*)\1[^\n]*\n.*?^\s*\2\s*$', re.S | re.M)
# `<<`, not `<<<`; the delimiter word ends at whitespace or a shell operator.
HEREDOC_START = re.compile(r'(?<!<)<<(?!<)(-?)[ \t]*((?:\\.|\'[^\']*\'|"(?:\\.|[^"\\])*"|[^\s;&|()<>\'"\\])+)')
QUOTED = re.compile(r"""(-\w*c\s+)?('[^']*'|"(?:\\.|[^"\\])*")""")
DELETE = re.compile(r'(?:^|[;&|({\n]|\b(?:then|do|else|elif)\s|-\w*c\s+[\'"])\s*'
                    r'(?:\w+=\S*\s+)*' + WRAPPERS + r'(?:\w+=\S*\s+)*'
                    r'(?P<tool>(?:[\w.~-]*/)*(?:rm|trash-put|trash)|gio\s+trash)(?=\s)')
CD = re.compile(r'(?:^|[;&|(\n])\s*cd(?=\s)')
SEPARATORS = r'&&|\|\||[;&|()\n]'
# A last path component that is only a substitution: `$x`, `${x}`, `$(cmd)` or `cmd`.
# Placeholders for a $, backtick or ~ that quotes keep literal.
LITERAL = {'$': '\x01', '`': '\x02', '~': '\x03'}
BARE_SUBSTITUTION = re.compile(r'\$\{?\w+\}?|\$\(.*\)|`.*`', re.S)
# Command words for the `bunx skills add` rule, read with shell quoting.
OPERATORS = ';&|()`\n'
# Options of PREFIXES that take the next word as their value (sudo -u USER, nice -n 10).
VALUE_OPTIONS = {'sudo': {'-u', '-g', '-h', '-p', '-r', '-t', '-C', '-D', '-R', '-T', '-U',
                          '--user', '--group', '--host', '--prompt', '--role', '--type',
                          '--chdir', '--chroot', '--close-from', '--command-timeout',
                          '--other-user'},
                 'nice': {'-n', '--adjustment'},
                 'ionice': {'-c', '-n', '--class', '--classdata'},
                 'env': {'-u', '-C', '-S', '--unset', '--chdir'},
                 'exec': {'-a'},
                 'xargs': {'-I', '-n', '-P', '-L', '-s', '-a', '-d', '-E', '--max-args',
                           '--max-procs', '--max-lines', '--max-chars', '--arg-file', '--delimiter'},
                 'time': {'-f', '-o', '--format', '--output'},
                 'timeout': {'-k', '-s', '--kill-after', '--signal'},
                 'stdbuf': {'-i', '-o', '-e', '--input', '--output', '--error'},
                 'taskset': {'-c', '--cpu-list'},
                 'systemd-run': {'-p', '-u', '-E', '-H', '-M', '--property', '--unit', '--setenv',
                                 '--slice', '--uid', '--gid', '--working-directory',
                                 '--description', '--host', '--machine'}}
SHELLS = {'sh', 'bash', 'zsh', 'dash'}
PREFIXES = {'sudo', 'nice', 'ionice', 'env', 'exec', 'command', 'xargs', 'nohup', 'time',
            'timeout', 'setsid', 'stdbuf', 'taskset', 'systemd-run'}
ASSIGNMENT = re.compile(r'^[A-Za-z_]\w*=')
# A wrapper's bare argument: timeout's duration, taskset's mask.
WRAPPER_NUMBER = re.compile(r'\.?\d\S*')
# A redirection before a command; without an attached target the next word is that target.
REDIRECTION = re.compile(r'\d*[<>]+&?(?P<target>.*)')
# Words that may come before a command in a statement.
SHELL_KEYWORDS = {'{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do'}
# pkill short options that take a value, so the rest of a cluster such as -ufoo is that value.
PKILL_VALUE_FLAGS = 'gGOPstuUFrq'
INSTALL_SCRIPT = 'scripts/install-skills.py'
SCRIPT_RUN = re.compile(r'(?:^|[;&|(\s])(?:(?:ba|z|da)?sh\s+(?:-\S+\s+)*)?'
                        r'(?P<path>(?:[\w.~/-]*/)?[\w.-]+\.sh)\b')

SCAN_MESSAGE = ('Blocked: this scans the whole filesystem (rooted at {root}). On a shared host '
                'that keeps large or slow disks busy for hours and slows every other agent and '
                'service. Search a narrower path instead: the project folder, a folder under '
                '$HOME, /etc, /usr or /opt. To find a program on PATH use `command -v NAME`; '
                '`find / -maxdepth 3 ...` is allowed.')
LOAD_MESSAGE = ('Blocked: this generates CPU load on every core ({where}). Other agents and '
                'services share this host. Pin the load to at most {cores} cores, for example '
                '`taskset -c 0-{last} <command>` (child processes inherit the limit, so wrapping '
                'the script that starts the load is enough), or '
                '`systemd-run --user --scope --slice=lat-tests.slice -p CPUQuota={quota}% <command>` '
                '(AllowedCPUs only works where cpuset is delegated to the user manager; here it does not).')
TEST_MESSAGE = ('Blocked: this runs tests without a memory limit and a timeout. A runaway test can '
                'take all the memory of this shared host. Run it as `systemd-run --user --scope -q '
                '--slice=lat-tests.slice -p MemoryMax={limit} -p MemorySwapMax=0 -p OOMPolicy=continue timeout <seconds> '
                '<test command>`; only the test is killed if it goes over.')
HEREDOC_MESSAGE = ('Blocked: the heredoc <<{name} is unquoted and its body contains {what}, so the '
                   'shell runs that as a command while writing the text. Quote the delimiter '
                   "(<<'{name}') to keep the body literal, or write the file with the Write tool "
                   'and pass it with --file. If you meant to insert command output, run the '
                   'command into a variable first and use the variable in the heredoc.')
EMPTY_MESSAGE = ('Blocked: {tool} {word} ends in a substitution. If it comes out empty, {tool} '
                 'deletes the parent folder instead. Check the value first, or write it as '
                 '${{name:?}} so the shell stops on an empty value.')
PROTECTED_MESSAGE = ('Blocked: {tool} {word} would delete {path}, which holds agent conversation '
                     'records or state that other sessions use. Delete single files inside it '
                     'instead (as the session-manager skill does), or ask the user.')

INSTALL_MESSAGE = ('Blocked: this installs skills straight from the LoopAgentTeams repo at '
                   '{repo}, which skips the check that each skill passed its full suite for '
                   'its current content. Run the install script instead; it installs only '
                   'verified skills and otherwise lists the suites to run first:\n'
                   '  uv run --no-project python {script} [--skill NAME ...]\n'
                   'Installs from other sources (for example mattpocock/skills) are not '
                   'affected.')
KILL_MESSAGE = ('Blocked: {tool} reaches every process that matches, including your own shell, '
                'other agents and live services. Find the process with `pgrep -af PATTERN`, '
                'check that it is yours, then `kill <PID>`; for a process you start yourself, '
                'keep its PID (`$!`).')


def config_path():
    base = os.environ.get('XDG_CONFIG_HOME') or str(Path.home() / '.config')
    return Path(os.environ.get('HOST_GUARD_CONFIG') or Path(base) / 'host-guard/config.json')


def load_config():
    """Extra scan roots, the core limit and the test memory limit; a bad or missing file falls back to defaults."""
    try:
        data = json.loads(config_path().read_text())
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    extra = [r for r in data.get('extra_scan_roots', []) if isinstance(r, str) and r.startswith('/')]
    cores = data.get('max_load_cores')
    if not isinstance(cores, int) or isinstance(cores, bool) or cores < 1:
        cores = max(1, (os.cpu_count() or 4) // 4)
    memory = data.get('test_memory_limit')
    if not isinstance(memory, str) or not re.fullmatch(r'\d+[KMGT]?', memory):
        memory = DEFAULT_TEST_MEMORY
    secrets = data.get('secret_paths')
    secrets = [p for p in secrets if isinstance(p, str)] if isinstance(secrets, list) else []
    return {'roots': {r.rstrip('/') or '/' for r in (*DEFAULT_ROOTS, *extra)}, 'cores': cores,
            'test_memory': memory, 'secret_paths': secrets}


def code_only(text):
    """Shell text with heredoc bodies and quoted data blanked; `sh -c '...'` kept."""
    text = HEREDOC.sub('', text)
    return QUOTED.sub(lambda m: m.group(0) if m.group(1) else '""', text)


def substitution(body):
    """'a backtick' or '$(' for the first expansion the shell runs in a heredoc body, else None."""
    i = 0
    while i < len(body):
        if body[i] == '\\':
            i += 2
            continue
        if body[i] == '`':
            return 'a backtick'
        if body.startswith('$(', i):
            return '$('
        i += 1
    return None


def protected_dirs():
    """Folders of agent conversation records and state: never deleted as a whole."""
    home = Path.home()
    claude = Path(os.environ.get('CLAUDE_CONFIG_DIR') or home / '.claude')
    codex = Path(os.environ.get('CODEX_HOME') or home / '.codex')
    state = Path(os.environ.get('XDG_STATE_HOME') or home / '.local/state')
    return {os.path.normpath(p) for p in (claude, claude / 'projects', codex, codex / 'sessions',
                                          codex / 'archived_sessions', home / '.hcom',
                                          state / 'lat')}


def blank_data(text):
    """text with heredoc bodies and quoted data turned to spaces, same length and lines; the
    script after `-c` is kept, since it runs."""
    def spaces(match):
        return re.sub(r'[^\n]', ' ', match.group(0))
    text = HEREDOC.sub(spaces, text)
    return QUOTED.sub(lambda m: m.group(0) if m.group(1) else spaces(m), text)


def scan_word(word):
    """Yield (index, char, stack) for each char of a shell word: stack is the tuple of quotes
    and substitutions ("'", '"', '$(' or a backtick) the char sits in, innermost last. An
    escaped char is skipped."""
    stack, i = [], 0
    while i < len(word):
        char, top = word[i], stack[-1] if stack else None
        yield i, char, tuple(stack)
        if top == "'":
            if char == "'":
                stack.pop()
        elif char == '\\':
            i += 1
        elif char == top and char in '`"':
            stack.pop()
        elif word.startswith('$(', i):
            stack.append('$(')  # the ( comes next, already inside the substitution
        elif char == ')' and top == '$(':
            stack.pop()
        elif char in '`"' or char == "'" and top != '"':
            stack.append(char)
        i += 1


def in_substitution(stack):
    return '$(' in stack or '`' in stack


def command_words(text, start):
    """The raw words of the shell command starting at start, up to ; & | ) or a newline."""
    words, begin = [], None
    for i, char, stack in scan_word(text[start:] + '\n'):
        if not stack and (char.isspace() or char in ';&|)'):
            if begin is not None:
                words.append(text[start + begin:start + i])
                begin = None
            if char != ' ' and char != '\t':
                break
        elif begin is None:
            begin = i
    else:
        if begin is not None:  # an unclosed quote: the rest is one word (a `-c "..."` script)
            words.append(text[start + begin:].rstrip())
    return words


def shell_chars(word):
    """[(index, char)] of the word as the shell reads it, quotes removed. Substitutions stay as
    written; a $, backtick or ~ that quotes keep literal becomes its LITERAL placeholder."""
    out = []
    for i, char, stack in scan_word(word):
        if in_substitution(stack):
            out.append((i, char))
        elif stack[-1:] == ("'",):
            if char != "'":
                out.append((i, LITERAL.get(char, char)))
        elif char == '"' or char == "'" and not stack:
            continue
        elif stack and char == '~':
            out.append((i, LITERAL['~']))
        else:
            out.append((i, char))
    return out


def word_text(word):
    return ''.join(char for _, char in shell_chars(word))


def last_component(word):
    """(parent, last) of the shell text of a word, split on its last slash outside a
    substitution, trailing slashes ignored; parent is empty when there is no such slash."""
    chars = shell_chars(word)
    cut = None
    for i, char, stack in scan_word(word):
        if char == '/' and not in_substitution(stack) and word[i + 1:].strip("/'\""):
            cut = i
    if cut is None:
        return '', ''.join(char for _, char in chars).rstrip('/')
    parent = ''.join(char for i, char in chars if i < cut)
    last = ''.join(char for i, char in chars if i > cut)
    return parent or '/', last.rstrip('/')


def resolve_path(text, cwd):
    """The path a shell word names, or None when it holds a substitution the hook cannot
    know. ~ and the variables of the folders the rules protect are expanded."""
    path = text
    for name, default in (('CLAUDE_CONFIG_DIR', None), ('CODEX_HOME', None),
                          ('XDG_STATE_HOME', None), ('VM_HOME', None),
                          ('HOME', str(Path.home()))):
        value = os.environ.get(name) or default
        if value:
            path = re.sub(r'\$\{?' + name + r'\}?(?![\w])', lambda _: value, path)
    path = str(Path.home()) + path[1:] if path == '~' or path.startswith('~/') else path
    if '$' in path or '`' in path:
        return None
    for char, placeholder in LITERAL.items():
        path = path.replace(placeholder, char)
    return os.path.normpath(os.path.join(str(cwd), path))


def cd_target(words):
    """The folder word of a `cd` command's words; ~ when it names none."""
    target = [w for w in words[1:] if w not in ('--', '-L', '-P', '-e', '-@')]
    return target[0] if target else '~'


def operators(code):
    """The separators in code, without a newline that only continues a line after && || |."""
    found, end = [], 0
    for match in re.finditer(SEPARATORS, code):
        sep = match.group(0)
        waiting = (found[-1:] in (['&&'], ['||'], ['|'])
                   and not code[end:match.start()].strip(' \t\\'))
        if not (sep == '\n' and waiting):
            found.append(sep)
        end = match.end()
    return found


def places(command, code, before, cwd):
    """Every folder a command may run in at offset before. A cd that starts a statement and
    is joined to the delete only by && is sure to apply; any other cd (skipped after ||, in
    a pipeline or a subshell, followed by ;) may or may not."""
    found = {cwd}
    for match in CD.finditer(code):
        if match.start() >= before:
            break
        words = command_words(command, match.end())
        if not words:
            continue
        moved = [resolve_path(word_text(words[0]), here) for here in found]
        ahead = operators(code[:match.end() - 2])
        between = operators(code[match.end():before])
        sure = (all(moved) and ahead[-1:] != ['||'] and ahead[-1:] != ['|']
                and between and all(sep == '&&' for sep in between))
        found = set(moved) if sure else found | {p for p in moved if p}
    return found


def risky_delete(command, cwd):
    """(message, fields) for a delete that can wipe a folder by mistake, or None."""
    code = blank_data(command)
    protected = protected_dirs()
    projects = os.path.join(os.path.normpath(Path(os.environ.get('CLAUDE_CONFIG_DIR')
                                                  or Path.home() / '.claude')), 'projects')
    for match in DELETE.finditer(code):
        tool = os.path.basename(' '.join(match.group('tool').split()))
        folders = places(command, code, match.start('tool'), cwd)
        for word in command_words(command, match.end()):
            text = word_text(word)
            shown = text.translate({ord(v): k for k, v in LITERAL.items()})
            if text.startswith('-'):
                continue
            parent, last = last_component(word)
            if parent and BARE_SUBSTITUTION.fullmatch(last):
                return EMPTY_MESSAGE, {'tool': tool, 'word': shown}
            for folder in folders:
                path = resolve_path(text, folder)
                if path and (path in protected or os.path.dirname(path) == projects
                             or any(p.startswith(path.rstrip('/') + '/') for p in protected)):
                    return PROTECTED_MESSAGE, {'tool': tool, 'word': shown, 'path': path}
    return None


def heredoc_word(word):
    """(delimiter, quoted) for the word after `<<`."""
    name = re.sub(r'\\(.)|\'([^\']*)\'|"((?:\\.|[^"\\])*)"',
                  lambda m: m.group(1) or m.group(2) or m.group(3) or '', word)
    return name, any(c in word for c in '\'"\\')


def _quote_states(line):
    """Yield (index, char, quote) with the quote in force before each character; a backslash
    outside single quotes escapes the next character."""
    quote, skip = None, False
    for i, char in enumerate(line):
        if skip:
            skip = False
        elif quote == "'":
            yield i, char, quote
            quote = None if char == "'" else quote
            continue
        elif char == '\\':
            yield i, char, quote
            skip = True
            continue
        else:
            yield i, char, quote
            if quote:
                quote = None if char == quote else quote
            elif char in '\'"':
                quote = char
            continue
        yield i, char, quote


def shell_text_end(line):
    """Where the live shell text of a line ends: the start of an unquoted `# comment`."""
    for i, char, quote in _quote_states(line):
        if char == '#' and not quote and (i == 0 or line[i - 1] in ' \t'):
            return i
    return len(line)


def quoted_at(line, index):
    """True when index sits inside a quoted string of the line."""
    return any(i == index and quote for i, _, quote in _quote_states(line))


def heredoc_end(text, opener, position):
    """The match of the delimiter line closing a heredoc whose body starts at position, or None."""
    strip = r'\t*' if opener.group(1) else ''
    name = heredoc_word(opener.group(2))[0]
    return re.compile(r'^' + strip + re.escape(name) + r'$', re.M).search(text, position)


def expanding_heredoc(command):
    """(delimiter, what) for the first unquoted heredoc whose body substitutes a command.

    Walks the heredocs in order and skips each body, so text inside a quoted heredoc that
    looks like another heredoc is not read as one. Several openers on one line take their
    bodies one after the other.
    """
    position = 0
    while True:
        match = HEREDOC_START.search(command, position)
        if not match:
            return None
        line_end = command.find('\n', match.end())
        if line_end < 0:
            return None
        header = command[match.end():line_end]
        header = header[:shell_text_end(header)]
        openers = [match, *(m for m in HEREDOC_START.finditer(header)
                            if not quoted_at(header, m.start()))]
        position = line_end + 1
        for opener in openers:
            name, quoted = heredoc_word(opener.group(2))
            end = heredoc_end(command, opener, position)
            if not quoted:
                found = substitution(command[position:end.start() if end else len(command)])
                if found:
                    return name, found
            if not end:
                return None
            position = end.end() + 1


def scan_root(command, roots):
    """The protected root a shell command scans, or None."""
    for match in SCAN.finditer(code_only(command)):
        tool, args = match.group('tool'), match.group('args')
        words = args.split()
        hit = next((w for w in words if w.startswith('/') and (w.rstrip('/') or '/') in roots), None)
        if hit is None:
            continue
        if tool == 'ls' and not re.search(r'(?:^|\s)-\w*R', args):
            continue
        if tool == 'grep' and not re.search(
                r'(?:^|\s)(?:-\w*[rR]|--recursive|--dereference-recursive)', args):
            continue
        if tool in ('find', 'bfs') and re.search(r'-maxdepth\s+[0-3]\b', args):
            continue
        return hit.rstrip('/') or '/'
    return None


def taskset_cores(text):
    """Number of cores in the first `taskset -c LIST`, or None when absent."""
    match = TASKSET_LIST.search(text)
    if not match:
        return None
    count = 0
    for part in match.group('list').split(','):
        low, _, high = part.partition('-')
        if low.isdigit():
            count += (int(high) - int(low) + 1) if high.isdigit() else 1
    return count


def unlimited_load(text, cores):
    """True when a line of text starts CPU load without a core limit (or above it)."""
    for line in code_only(text).splitlines():
        if not LOAD.search(line):
            continue
        if not LIMIT.search(line):
            return True
        used = taskset_cores(line)
        if used is not None and used > cores:
            return True
    return False


def memory_limit_usable():
    """systemd-run --user needs the binary and a running user manager; elsewhere the
    suggested command would fail, so the rule stays out of the way."""
    runtime = os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}'
    return bool(shutil.which('systemd-run')) and Path(runtime, 'systemd/private').exists()


def shell_code(text):
    """Like code_only, but a quoted word after -c stays only as a shell's script: in
    `grep -c 'pytest' file` it is data."""
    def keep(match):
        script = match.group(1) and SHELL_BEFORE.search(match.string[:match.start()])
        return match.group(0) if script else '""'
    return QUOTED.sub(keep, HEREDOC.sub('', text))


def unlimited_tests(command):
    """True when a test runner starts without both a memory limit and a timeout."""
    for match in TEST_RUN.finditer(shell_code(command)):
        prefix = match.group('prefix')
        if not MEMORY_CAP.search(prefix) or not TIME_CAP.search(prefix):
            return True
    return False


def called_scripts(command, cwd):
    """Readable shell scripts a command runs, with their text."""
    found = []
    for match in SCRIPT_RUN.finditer(command):
        path = Path(os.path.expanduser(match.group('path')))
        path = path if path.is_absolute() else Path(cwd) / path
        try:
            if path.is_file() and path.stat().st_size <= SCRIPT_MAX_BYTES:
                found.append((str(path), path.read_text(errors='replace')))
        except OSError:
            continue
    return found


def load_problem(command, cwd, cores):
    """Where unlimited CPU load starts, or None."""
    limited_outside = LIMIT.search(command) and (taskset_cores(command) or 0) <= cores
    if unlimited_load(command, cores):
        return 'in this command'
    if limited_outside:
        return None  # the whole command, scripts included, already runs on few cores
    for path, text in called_scripts(command, cwd):
        if unlimited_load(text, cores):
            return f'in {path}'
    return None


def lat_repo(path):
    """The LoopAgentTeams checkout that holds path (it has the install script), or None."""
    for folder in (path, *path.parents):
        if (folder / INSTALL_SCRIPT).is_file() and (folder / 'skills').is_dir():
            return folder
    return None


def repo_install(command, cwd):
    """The LoopAgentTeams checkout a `bunx skills add` in command installs from, or None.

    The command is split into words and operators with shell quoting, so quoted text is
    data (`echo "x; bunx skills add ..."`); a `sh -c` body is read as a command of its own.
    `cd DIR` moves the directory relative sources are read from, within its `( )` or
    `sh -c` scope. A source is a word that looks like a path (~, /, ., $VAR or a slash);
    skill names and options are not."""
    tokens = shell_tokens(command)
    base, scopes, words, in_backticks = Path(cwd), [], [], False
    for token in [*tokens, (';',)]:
        if isinstance(token, str):
            words.append(token)
            continue
        repo, base = command_install(words, base)
        if repo:
            return repo
        words = []
        opening = token == ('(',) or token == ('`',) and not in_backticks
        if token == ('`',):
            in_backticks = not in_backticks
        if opening:
            scopes.append(base)
        elif token in ((')',), ('`',)) and scopes:
            base = scopes.pop()
    return None


def double_quote_end(text, start):
    """Where the double quote opened before start closes. A heredoc inside `$(...)` is skipped
    whole, so quotes in its body do not close it (git commit -m "$(cat <<'EOF' ...)."""
    i, substituting = start, False
    while i < len(text) and text[i] != '"':
        if text[i] == '\\':
            i += 2
            continue
        substituting = substituting or text.startswith('$(', i)
        opener = HEREDOC_START.match(text, i) if substituting else None
        line_end = text.find('\n', opener.end()) if opener else -1
        end = heredoc_end(text, opener, line_end + 1) if line_end >= 0 else None
        i = end.end() if end else i + 1
    return i


class Word(str):
    """A shell word with its quotes removed; live holds what the shell expands in it (see
    expansion_at), which quoting alone tells apart: `"$1"` is live, `'$1'` is text. fed is
    True for the last word before an unquoted `...` that adds words to the same command."""
    live = frozenset()
    fed = False


def expansion_at(text, i):
    """What a `$` at text[i] expands, as live_expansions records it, else None."""
    if text.startswith('$(', i):
        return '$('
    positional = POSITIONAL_REF.match(text, i)
    if positional:
        return positional.group(0).replace('{', '').replace('}', '')
    variable = VARIABLE_REF.match(text, i)
    return variable.group(1) if variable else None


def live_expansions(text, quote=''):
    """What shell text expands when it runs, outside single quotes and escapes: '`' and
    '$(' for substitutions, '$1', '$@' ... for positional parameters, and variable names
    (`awk '$1 == x'` and `echo 'run `make`'` are only text). quote '"' reads text as the
    inside of double quotes."""
    found, i = set(), 0
    while i < len(text):
        char = text[i]
        if char == '\\' and quote != "'":
            i += 2
            continue
        if char in '\'"' and quote in ('', char):
            quote = '' if quote else char
        elif char == '`' and quote != "'":
            found.add('`')
        elif char == '$' and quote != "'":
            found.add(expansion_at(text, i))
        i += 1
    found.discard(None)
    return found


def shell_tokens(text, include_heredocs=False):
    """Words (quotes removed, as Word) and operators (1-tuples) of shell text. An operator is only
    an unquoted, unescaped character of OPERATORS; `#` starting a word comments out the
    rest of the line. An unclosed quote runs to the end of the text. Heredoc bodies are
    dropped, up to their delimiter line or the end of the text; `<<` within `((...))` is a
    shift. The & of `>&` stays in its word."""
    tokens, word, quoted, i, bodies, arithmetic = [], [], False, 0, [], 0
    live = set()

    def end_word():
        nonlocal word, quoted, live
        if word or quoted:
            tokens.append(Word(''.join(word)))
            tokens[-1].live = frozenset(live)
        word, quoted, live = [], False, set()

    while i < len(text):
        char = text[i]
        if char == '\\' and i + 1 < len(text):
            if text[i + 1] != '\n':  # a line continuation joins the lines
                word.append(text[i + 1])
            i += 2
            continue
        if char in '\'"':
            close = double_quote_end(text, i + 1) if char == '"' else text.find("'", i + 1)
            close = len(text) if close < 0 else close
            word.append(text[i + 1:close])
            if char == '"':
                live |= live_expansions(text[i + 1:close], '"')
            quoted, i = True, close + 1
            continue
        if char == '#' and not word and not quoted:
            i = text.find('\n', i)
            i = len(text) if i < 0 else i
            continue
        if char == '(' and (arithmetic or text.startswith('((', i)):
            arithmetic += 1
        elif char == ')' and arithmetic:
            arithmetic -= 1
        opener = HEREDOC_START.match(text, i) if char == '<' and not arithmetic else None
        if opener:
            end_word()
            body = None
            if include_heredocs:
                body = Word('')
                body.heredoc = ''
                tokens.append(body)
            bodies.append((opener, body))
            i = opener.end()
            continue
        if char == '&' and word[-1:] in (['>'], ['<']):
            word.append(char)
        elif char in OPERATORS:
            end_word()
            if char == '`' and tokens and isinstance(tokens[-1], Word) and \
                    tokens.count(('`',)) % 2 == 0 and not REDIRECTION.fullmatch(tokens[-1]):
                tokens[-1].fed = True  # `cat `printf x``: cat gets the output as words
            tokens.append((char,))
            if char == '\n':
                for opener, body in bodies:
                    end = heredoc_end(text, opener, i + 1)
                    if body is not None:
                        body.heredoc = text[i + 1:end.start() if end else len(text)]
                    i = end.end() if end else len(text)
                bodies = []
        elif char in ' \t\r':
            end_word()
        else:
            if char == '$':
                live.add(expansion_at(text, i))
                live.discard(None)
            word.append(char)
        i += 1
    end_word()
    return tokens


def after_prefixes(words):
    """The words of a simple command past shell keywords, assignments, redirections and
    PREFIXES with their options and bare numbers; empty for `command -v NAME`, which only looks NAME up."""
    prefix = None
    while words:
        word, name = words[0], os.path.basename(words[0])
        redirection = REDIRECTION.fullmatch(word)
        if redirection:
            words = words[1:] if redirection.group('target') else words[2:]
        elif name in PREFIXES:
            prefix, words = name, words[1:]
        elif (ASSIGNMENT.match(word) or word in SHELL_KEYWORDS
              or prefix and WRAPPER_NUMBER.fullmatch(word)):
            words = words[1:]
        elif prefix and word.startswith('-'):
            if prefix == 'command' and word in ('-v', '-V'):
                return []
            words = words[2:] if word in VALUE_OPTIONS.get(prefix, ()) else words[1:]
        else:
            break
    return words


def shell_script(words):
    """The script of a shell command's -c option, or None."""
    flag = next((i for i, w in enumerate(words[1:], 1)
                 if w.startswith('-') and not w.startswith('--') and 'c' in w), None)
    return words[flag + 1] if flag is not None and flag + 1 < len(words) else None


def command_install(words, base):
    """(checkout the simple command installs from or None, directory after it)."""
    def where(word):
        return base / os.path.expanduser(os.path.expandvars(word))

    words = after_prefixes(words)
    name = os.path.basename(words[0]) if words else ''
    if name == 'cd':
        return None, where(cd_target(words))
    if name in SHELLS:
        body = shell_script(words)
        return (repo_install(body, base) if body else None), base
    if name in ('bunx', 'npx'):
        rest = words[1:]
    elif (name, words[1:2]) in (('bun', ['x']), ('pnpm', ['dlx'])):
        rest = words[2:]
    else:
        return None, base
    while rest and rest[0].startswith('-'):
        rest = rest[1:]
    if len(rest) < 2 or not re.fullmatch(r'skills(@\S+)?', rest[0]) \
            or rest[1] not in ('add', 'a', 'install', 'i'):
        return None, base
    for word in rest[2:]:
        if word.startswith('-') or not (word.startswith(('~', '.', '$')) or '/' in word):
            continue
        source = where(word).resolve()
        repo = source.is_dir() and lat_repo(source)
        if repo:
            return repo, base
    return None, base


def pkill_full(args):
    """True when pkill arguments ask to match the full command line."""
    for word in args:
        if word == '--':
            return False
        if word.startswith('--'):
            if '--full'.startswith(word):
                return True
        elif word.startswith('-'):
            for char in word[1:]:
                if char == 'f':
                    return True
                if char in PKILL_VALUE_FLAGS:
                    break
    return False


def pattern_kill(command):
    """'pkill -f' or 'killall' when a command of the shell text runs it, else None. The text is
    read with shell quoting, so quoted text and heredoc bodies are data; a `sh -c` script is
    read as a command of its own."""
    words = []
    for token in [*shell_tokens(command), (';',)]:
        if isinstance(token, str):
            words.append(token)
            continue
        words = after_prefixes(words)
        name = os.path.basename(words[0]) if words else ''
        if name in SHELLS:
            found = pattern_kill(shell_script(words) or '')
            if found:
                return found
        elif name == 'killall':
            return name
        elif name == 'pkill' and pkill_full(words[1:]):
            return 'pkill -f'
        words = []
    return None


# ---------------------------------------------------------------- host VMs (vm skill)

VM_SCRIPT = SCRIPT.parents[2] / 'vm/scripts/vm.py'
VM_COMMAND = shlex.join(['uv', 'run', '--no-project', 'python', str(VM_SCRIPT)])
# machines.yaml is the machine list (the user edits it, agents go through `vm add`);
# machines.index.json is vm's generated copy this hook reads, since the hook has no YAML
# reader. machines.json is the list before the YAML move, read only until vm migrates it.
# host.yaml is the host list and hosts.index.json its generated copy (#843).
VM_STATE_FILES = ('machines.yaml', 'machines.index.json', 'machines.json', 'leases.json',
                  'watch-state.json', 'vm.log', '.lock', 'host.yaml', 'hosts.index.json')
OLD_VM_FOLDER = 'vm-busi'
DOCKER_POWER = {'start', 'stop', 'restart', 'kill', 'rm', 'pause', 'unpause'}
COMPOSE_STARTS = {'up', 'create', 'run', 'start', 'restart'}
COMPOSE_ACTIONS = DOCKER_POWER | COMPOSE_STARTS | {'down'}
DOCKER_VALUE_OPTIONS = {'-H', '--host', '-c', '--context', '--config', '-l', '--log-level',
                        '--tlscacert', '--tlscert', '--tlskey'}
COMPOSE_VALUE_OPTIONS = {'-f', '--file', '-p', '--project-name', '--project-directory',
                         '--env-file', '--profile', '--ansi', '--progress', '--parallel'}
COMPOSE_FILES = ('compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml')
DESTROY_TOOLS = {'rm', 'rmdir', 'unlink', 'shred', 'trash-put', 'trash'}
WRITE_TOOLS = {'tee', 'truncate', 'touch', 'sponge'}
IN_PLACE_TOOLS = {'sed', 'perl'}
COPY_TOOLS = {'cp', 'install', 'ln', 'rsync', 'scp'}
SYSTEMCTL_STARTS = {'start', 'enable', 'restart', 'reenable', 'link', 'try-restart',
                    'reload-or-restart', 'try-reload-or-restart'}
# The one sanctioned VM service: the vm watcher.
VM_WATCH_UNIT = 'vm-watch'
UNIT_SUFFIXES = ('.service', '.timer')
SYSTEMCTL_VALUE_OPTIONS = {'-H', '--host', '-M', '--machine', '-p', '--property', '-t', '--type',
                           '--state', '-n', '--lines', '-o', '--output', '--root', '-s',
                           '--signal', '--kill-whom', '--job-mode', '--what', '--timestamp'}
SEARCH_TOOLS = {'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'}
INTERPRETERS = ('python', 'uv')
OUT_REDIRECT = re.compile(r'(?:\d*|&)>{1,2}\|?(?P<target>.*)')
GLOB_CHARS = '*?['
FILE_TOOLS = {'Write': 'file_path', 'Edit': 'file_path', 'NotebookEdit': 'notebook_path'}

VM_USAGE = ('`vm` is `{vm}`: `vm list` shows who has each machine, `vm borrow <machine> '
            '"<purpose>" [--hours N]` borrows and starts one, `vm extend <machine>` keeps it '
            'longer, `vm start <machine>` starts one you already borrowed, `vm return <machine>` '
            'stops it and gives it back.')
VM_POWER_MESSAGE = ('Blocked: {container} is the host VM `{machine}`. Starting or stopping it '
                    'directly goes around its borrow record, so another agent\'s machine can go '
                    'down, or stay on with nobody owning it. Use the vm command instead. ' + VM_USAGE)
VM_STATE_MESSAGE = ('Blocked: {path} is vm state (machine list, leases, watcher state, log or '
                    'lock); only the vm command writes it, inside its lock (the user may edit '
                    'machines.yaml by hand; ask them for changes to it). Change a lease with '
                    'the vm command (`vm extend`, `vm return`, `vm add` for a new machine) and read '
                    'the files or `vm list` to look. ' + VM_USAGE)
VM_SCHEDULE_MESSAGE = ('Blocked: this sets up a {kind} that turns a host VM on or off. The vm '
                       'watcher already stops a machine when its lease ends, and it is the only '
                       'scheduler for VMs. Borrow for the time you need (`vm borrow <machine> '
                       '"<purpose>" --hours N`, at most 8), `vm extend` to keep it, and `vm return` '
                       'when done. ' + VM_USAGE)
VM_RUN_MESSAGE = ('Blocked: {what} with /dev/kvm starts a VM at once, which skips the memory '
                  'check and the borrow record. For a new machine: `vm add <machine> --container '
                  '<name> ...` (you become its borrower), then `docker create` (not run) with the '
                  'registered name and mounts only under {root}/<machine>/, then `vm start '
                  '<machine>`. ' + VM_USAGE)
VM_CREATE_MESSAGE = ('Blocked: docker create with /dev/kvm makes a VM; {why} Only the current '
                     'borrower of a listed machine may create its container, with the registered '
                     'name and mounts only under {root}/<machine>/. Register a new machine with '
                     '`vm add <machine> --container <name> ...` first; then `vm start <machine>`. '
                     + VM_USAGE)
VM_HUMAN_MESSAGE = ('Blocked: `{flag}` is for the user only, in their own terminal. Agents borrow '
                    'as themselves (their HCOM name). If you need a machine someone else holds, '
                    'ask that borrower over HCOM or ask the user. ' + VM_USAGE)
VM_OLD_MESSAGE = ('Blocked: {path} is in the old VM folder ~/{old}, which is retired; VM data now '
                  'lives in {root}. {hint}')
VM_OLD_HINTS = (
    (('vmctl',), 'vmctl is replaced by the vm command: `vm borrow <machine> "<purpose>"` to start, '
                 '`vm return <machine>` to stop. ' + VM_USAGE),
    (('deadline', 'control.lock'), 'The deadline file is replaced by leases: `vm extend <machine>` '
                                   'keeps a machine longer. ' + VM_USAGE),
    (('guard.py', 'guard.log'), 'guard.py is replaced by the vm watcher (one systemd service); '
                                'its log is {root}/vm.log. ' + VM_USAGE),
    (('ssh-config',), 'Use `ssh -F {root}/ssh/config <ssh host>`; `vm status <machine>` shows the '
                      'ssh host and ports.'),
    (('creds', 'win-key', 'mac-key'), 'ssh keys now live in {root}/ssh/; connect with '
                                      '`ssh -F {root}/ssh/config <ssh host>`.'),
    (('browser',), 'Browser data for VM screens is in {root}/browser{rest}.'),
)
VM_EMULATOR_MESSAGE = ('Blocked: this starts the Android emulator {avd} directly, which goes around '
                       'vm borrowing: nobody can see who uses it, it skips the memory check, it '
                       'never stops at an expiry, and the vm watcher stops emulators that run '
                       'without a lease. Borrow it instead: `vm borrow android "<purpose>" --avd '
                       '{avd} [--hours N] [--emulator-args "<extra args>"]` starts it without a '
                       'window; operate it with `vm adb android --avd {avd} -- <adb args>`, never '
                       'with adb directly. `vm list android` lists the AVDs and `vm return android '
                       '--avd {avd}` stops it. Creating an AVD (`avdmanager create avd`) stays '
                       'allowed. ' + VM_USAGE)
VM_OLD_MOVED = 'The same data is under {root}{rest} after the move. ' + VM_USAGE
VM_OLD_FALLBACK = 'Each machine has its folder {root}/<machine>/. ' + VM_USAGE
# Direct adb (#828). Global options that take a value, attached (-P5037) or as the next word.
ADB_VALUE_OPTIONS = {'-s', '-t', '-H', '-P', '-L', '-p'}
ADB_LONG_VALUE_OPTIONS = {'--one-device'}
# Usages that never reach an adb server.
ADB_NO_SERVER = {'version', '--version', 'help', '--help'}
# Commands that stop, start or reset the server itself.
ADB_SERVER_COMMANDS = {'kill-server', 'start-server', 'reconnect', 'nodaemon', 'fork-server'}
# Variables that change which server adb uses or how a new server starts; the phone path
# allows none of them in the command text. ADB_SERVER_SOCKET and ANDROID_ADB_SERVER_ADDRESS
# are the variable forms of -L and -H.
ADB_SETTING_VARS = ('ANDROID_ADB_SERVER_PORT', 'ADB_USB', 'ADB_MDNS', 'ADB_EMU',
                    'ADB_LOCAL_TRANSPORT_MAX_PORT', 'VM_ADB_LEASE', 'ADB_SERVER_SOCKET',
                    'ANDROID_ADB_SERVER_ADDRESS')
# Commands that make the default server reach an address, and the names that mean this host.
ADB_ATTACH_COMMANDS = {'connect', 'pair'}
ADB_LOCAL_NAMES = {'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback'}
ASSIGNING_BUILTINS = {'export', 'declare', 'typeset', 'readonly', 'local'}
DEFAULT_ADB_PORT = 5037
VM_ADB_USAGE = ('Operate an emulator you borrowed with `vm adb android --avd {avd} -- <adb args>`: '
                'it adds the lease\'s own server port (-P), the emulator serial (-s) and the '
                'isolated environment for you, and only the borrower may use it; `vm status '
                'android` shows your AVD. Do not export ' + ', '.join(ADB_SETTING_VARS) + ' '
                'yourself: vm never puts them in your shell. ')
ADB_LEASE_MESSAGE = ('Blocked: this adb command reaches {what}, an emulator or a vm lease\'s own adb '
                     'server. Direct adb there goes around the lease\'s isolated server and can hit '
                     'another agent\'s emulator. ' + VM_ADB_USAGE + VM_USAGE)
ADB_LOCAL_MESSAGE = ('Blocked: `adb {verb} {target}` points the host\'s default adb server, which '
                     'the user\'s phones use, at an address on this host, where borrowed emulators '
                     'listen; that server must never see agent emulators. Phones over Wi-Fi keep '
                     'working with their own address. ' + VM_ADB_USAGE + VM_USAGE)
ADB_SERVER_MESSAGE = ('Blocked: `adb {verb}` stops, starts or resets the host\'s default adb server, '
                      'which the user\'s phones use, so it can cut a phone link. An emulator you '
                      'borrowed has its own server that vm starts and stops (`vm adb`, `vm return`). '
                      'If the phone link needs a reset, ask the user. ' + VM_USAGE)
ADB_SETTINGS_MESSAGE = ('Blocked: {what} changes which adb server this command uses or how that '
                        'server starts. Direct adb is allowed only against the host\'s default server '
                        '(port 5037; `-P 5037` is fine) with `-s <phone serial>` or as `adb devices`, '
                        'for when the user asked you to operate their phone; with other settings the '
                        'phone server could come up changed. Drop {what}. ' + VM_ADB_USAGE + VM_USAGE)
ADB_SERIAL_MESSAGE = ('Blocked: adb without `-s <serial>` against the host\'s default adb server '
                      'reaches whichever device is on it. When the user asked you to operate their '
                      'phone, find its serial with `adb devices` and run `adb -s <phone serial> ...`. '
                      + VM_ADB_USAGE + VM_USAGE)


class VmRegistry:
    """The vm data root, the machine list and the leases as this hook sees them. Missing or
    unreadable files read as empty, so then only VM writes and creates, direct emulator starts,
    the old folder and the adb rules that need no lease are blocked."""

    def __init__(self):
        root = os.environ.get('VM_HOME') or str(Path.home() / 'vm')
        self.root = os.path.normpath(os.path.join(os.getcwd(), os.path.expanduser(root)))
        self.old = os.path.join(str(Path.home()), OLD_VM_FOLDER)
        self.machines = self._read('machines.index.json', 'machines') \
            if os.path.exists(os.path.join(self.root, 'machines.index.json')) \
            else self._read('machines.json', 'machines')
        self.leases = self._read('leases.json', 'leases')
        # adb names of Android leases (#827): the lease's own server port and emulator serial
        self.adb_ports = {lease['adb_port']: lease.get('avd') for lease in self.leases.values()
                          if type(lease.get('adb_port')) is int}
        self.serials = {lease['serial']: lease.get('avd') for lease in self.leases.values()
                        if isinstance(lease.get('serial'), str)}
        self.containers = {m['container']: name for name, m in self.machines.items()
                           if isinstance(m.get('container'), str)}
        # hosts reached over ssh (#843); `local` is this controller
        self.hosts = {name: h for name, h in self._read('hosts.index.json', 'hosts').items()
                      if name != 'local' and isinstance(h.get('ssh'), str) and h['ssh']}
        self.states = {os.path.join(self.root, f) for f in VM_STATE_FILES}
        self.destroy = self.states | {self.root, *map(str, Path(self.root).parents)}
        words = '|'.join(re.escape(c) for c in self.containers)
        self.terms = re.compile(
            r'/dev/kvm|vm-busi|busi-vm|(?<![\w.-])(?:vmctl|guard\.py)(?![\w.-])'
            r'|(?<![\w.-])vm\.py(?![\w.-])(?!\s+(?:list|status)\b)'
            r'|~/vm(?![\w.-])|' + re.escape(self.root) + r'(?![\w.-])'
            + (r'|(?<![\w.-])(?:' + words + r')(?![\w.-])' if words else ''))

    def _read(self, name, key):
        try:
            data = json.loads(Path(self.root, name).read_text())
        except (OSError, ValueError):
            return {}
        value = data.get(key) if isinstance(data, dict) else None
        return {k: v for k, v in value.items() if isinstance(v, dict)} \
            if isinstance(value, dict) else {}


def within(path, folder):
    """True when path is folder or inside it."""
    return path == folder or path.startswith(folder.rstrip('/') + '/')


def path_hits(path, targets):
    """The targets a path names; * ? [ match within one path component, as the shell's do."""
    if path is None:
        return []
    forms = {path, os.path.realpath(path)}
    if not any(c in path for c in GLOB_CHARS):
        return [t for t in targets if t in forms or os.path.realpath(t) in forms]
    parts = path.split('/')
    return [t for t in targets if len(t.split('/')) == len(parts)
            and all(fnmatch.fnmatchcase(a, b) for a, b in zip(t.split('/'), parts))]


def substitutions(word):
    """The command texts of $(...) and backtick substitutions in a word."""
    found, i = [], 0
    while i < len(word):
        if word.startswith('$(', i) and not word.startswith('$((', i):
            depth, j = 1, i + 2
            while j < len(word) and depth:
                depth += {'(': 1, ')': -1}.get(word[j], 0)
                j += 1
            found.append(word[i + 2:j - 1] if not depth else word[i + 2:])
            i = j
        elif word[i] == '`':
            j = word.find('`', i + 1)
            j = len(word) if j < 0 else j
            found.append(word[i + 1:j])
            i = j + 1
        else:
            i += 1
    return found


def inner_script(rest):
    """The shell text a simple command runs as code: the -c script of a shell, or what eval
    joins from its arguments; else None."""
    name = os.path.basename(rest[0]) if rest else ''
    if name in SHELLS:
        return shell_script(rest)
    return ' '.join(rest[1:]) if name == 'eval' else None


def vm_statements(command, cwd, depth=0):
    """Yield (words, folder) for each simple command of shell text, including those in
    `sh -c` and `eval` scripts and in $(...) or backtick substitutions. folder is where a relative path
    points: a cd moves it for the rest of its ( ) or backtick scope."""
    base, scopes, words, in_backticks = Path(cwd), [], [], False
    for token in [*shell_tokens(command), (';',)]:
        if isinstance(token, str):
            words.append(token)
            continue
        if words:
            yield words, base
            rest = after_prefixes(words)
            name = os.path.basename(rest[0]) if rest else ''
            if name == 'cd':
                moved = resolve_path(cd_target(rest), base)
                base = Path(moved) if moved else base
            if depth < 4:
                script = inner_script(rest)
                if script:
                    yield from vm_statements(script, base, depth + 1)
                for word in words:
                    for inner in substitutions(word):
                        yield from vm_statements(inner, base, depth + 1)
        words = []
        opening = token == ('(',) or token == ('`',) and not in_backticks
        if token == ('`',):
            in_backticks = not in_backticks
        if opening:
            scopes.append(base)
        elif token in ((')',), ('`',)) and scopes:
            base = scopes.pop()


def split_redirections(words):
    """(words without redirections, the targets of output redirections)."""
    kept, targets, i = [], [], 0
    while i < len(words):
        word = words[i]
        out = OUT_REDIRECT.fullmatch(word)
        if out and not out.group('target').startswith('&'):
            target = out.group('target')
            if not target and i + 1 < len(words):
                i += 1
                target = words[i]
            targets.append(target)
        elif (inward := REDIRECTION.fullmatch(word)):  # an input: its target is only read
            i += 0 if inward.group('target') else 1
        else:
            kept.append(word)
        i += 1
    return kept, targets


HCOM_STOP_MESSAGE = (
    'Blocked: this command changes HOME or HCOM_DIR while still connected to Herdr. '
    'A test database can point at live processes or panes. Use a scrubbed copy made '
    'with copy-hcom-db.py and clear every HERDR_* variable in the test environment.'
)
HCOM_COPY_MESSAGE = (
    'Blocked: copying the live hcom database preserves live process and pane references. '
    'Use uv run --no-project python ' + str(Path(__file__).with_name('copy-hcom-db.py')) +
    ' <new-test-db> to make a scrubbed copy.'
)
HCOM_SHELL_VAR = re.compile(r'\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)')
SQLITE_COPY = re.compile(r'(?:^|[;\n])\s*(?:\.(?:backup|save)\b|VACUUM\s+(?:\w+\s+)?INTO\b)',
                         re.IGNORECASE)


def hcom_expand(word, env):
    """Expand simple path variables from the hook environment or the same command."""
    live = getattr(word, 'live', ())

    def value(match):
        name = match[1] or match[2]
        return env.get(name, match[0]) if name in live else match[0]

    expanded = HCOM_SHELL_VAR.sub(value, word)
    if expanded == '~' or expanded.startswith('~/'):
        expanded = env.get('HOME', '') + expanded[1:]
    return expanded


def hcom_set(words, env, expansion_env):
    for word in words:
        if ASSIGNMENT.match(word):
            name, value = hcom_expand(word, expansion_env).split('=', 1)
            if value == '~' or value.startswith('~/'):
                value = expansion_env.get('HOME', '') + value[1:]
            env[name] = value


def hcom_command_env(prefix, inherited):
    env = inherited.copy()
    in_env = False
    i = 0
    while i < len(prefix):
        word = prefix[i]
        name = os.path.basename(word)
        if name in PREFIXES:
            in_env = name == 'env'
        elif in_env and word in ('-i', '--ignore-environment', '-'):
            env.clear()
        elif in_env and word in ('-u', '--unset') and i + 1 < len(prefix):
            i += 1
            env.pop(prefix[i], None)
        elif in_env and (word.startswith('--unset=') or word.startswith('-u')):
            env.pop(word.split('=', 1)[1] if word.startswith('--') else word[2:], None)
        else:
            hcom_set([word], env, inherited)
        i += 1
    return env


def hcom_dir(env, cwd):
    directory = env.get('HCOM_DIR') or os.path.join(env.get('HOME', ''), '.hcom')
    if directory.startswith('~/') and env.get('HOME'):
        directory = env['HOME'] + directory[1:]
    return os.path.realpath(os.path.join(cwd, directory))


def hcom_destructive(rest, env):
    binary, *args = rest
    name = os.path.basename(hcom_expand(binary, env))
    if name == 'herdr':
        return any(args[i:i + 2] == ['pane', 'close'] for i in range(len(args) - 1))
    # Builds can be invoked through a variable the shell set before this hook call.
    variable_binary = binary.live and HCOM_SHELL_VAR.fullmatch(os.path.basename(binary))
    possible_hcom = name == 'hcom' or name.startswith(('hcom-', 'hcom_')) or variable_binary
    subcommand = next(iter(operands(rest, ('--name',))), '')
    return possible_hcom and subcommand in ('kill', 'stop')


def hcom_copy_problem(rest, words, cwd, shell, live_databases, piped_text, copies_stdout):
    name, *args = rest
    name = os.path.basename(name)
    if name not in ('cp', 'rsync', 'scp', 'install', 'sqlite3', 'cat', 'dd'):
        return False

    def live_source(word, directory=False):
        path = hcom_expand(word, shell)
        if name == 'sqlite3' and path.startswith('file:'):
            path = urllib.parse.unquote(path[5:].split('?', 1)[0])
        path = os.path.realpath(os.path.join(cwd, path))
        return bool(path_hits(path, live_databases)) or (
            directory and any(path == os.path.dirname(db) for db in live_databases)
        )

    if name == 'sqlite3':
        if not any(live_source(word) for word in args):
            return False
        sql = [*args, piped_text]
        for i, word in enumerate(words):
            if hasattr(word, 'heredoc'):
                sql.append(word.heredoc)
            elif match := re.fullmatch(r'0?<<<(.*)', word):
                sql.append(match[1] or next(iter(words[i + 1:i + 2]), ''))
        return any(SQLITE_COPY.search(text) for text in sql)

    if name == 'dd':
        return any(live_source(hcom_expand(word, shell)[3:])
                   for word in args if word.startswith('if='))
    if name == 'cat':
        return copies_stdout and any(live_source(word) for word in args)

    sources = []
    explicit_target = False
    i = 0
    while i < len(args):
        word = args[i]
        if word == '--':
            sources.extend(args[i + 1:])
            break
        if name in ('cp', 'install') and (word in ('-t', '--target-directory')
                or word.startswith(('-t', '--target-directory='))):
            explicit_target = True
            i += word in ('-t', '--target-directory')
        elif not word.startswith('-'):
            sources.append(word)
        i += 1
    if not explicit_target:
        sources = sources[:-1]
    return any(live_source(word, directory=True) for word in sources)


def hcom_problem(command, cwd, live, shell=None, depth=0):
    """Inspect command-local overrides and shell assignments without running the command."""
    if depth > 4:
        return None
    shell = (live if shell is None else shell).copy()
    live_dir = hcom_dir(live, cwd) if depth == 0 else live['HCOM_DIR']
    live = dict(live, HCOM_DIR=live_dir)
    live_databases = {os.path.realpath(os.path.join(base, 'hcom.db'))
                      for base in (live_dir, os.path.join(live['HOME'], '.hcom'))}
    words, scopes = [], []
    piped_text, in_pipeline, in_backticks = '', False, False
    tokens = [*shell_tokens(command, include_heredocs=True), (';',)]
    for i, token in enumerate(tokens):
        if isinstance(token, str):
            words.append(token)
            continue
        if token in (('|',), ('&',)) and token == tokens[i + 1]:
            continue  # the second token of || or && terminates the statement
        if token in (('|',), ('&',)) and i and token == tokens[i - 1]:
            token = (token[0] * 2,)
        plain, outputs = split_redirections([word for word in words if not hasattr(word, 'heredoc')])
        rest = after_prefixes(plain)
        local_change = not in_pipeline and token not in (('|',), ('&',))
        if rest:
            prefix = plain[:len(plain) - len(rest)]
            env = hcom_command_env(prefix, shell)
            name = os.path.basename(rest[0])
            if hcom_copy_problem(rest, words, cwd, shell, live_databases, piped_text,
                                 copies_stdout=bool(outputs) or token == ('|',)):
                return HCOM_COPY_MESSAGE
            if hcom_destructive(rest, env) and any(
                    value for key, value in env.items() if key.startswith('HERDR_')):
                home = os.path.realpath(os.path.join(cwd, env.get('HOME', '')))
                home_changed = home != live['HOME']
                if home_changed or hcom_dir(env, cwd) != live_dir:
                    return HCOM_STOP_MESSAGE
            script = inner_script(rest)
            if script and (problem := hcom_problem(script, cwd, live, env, depth + 1)):
                return problem
            if name == 'cd' and local_change:
                target = hcom_expand(cd_target(rest), shell)
                if '$' not in target:
                    cwd = os.path.realpath(os.path.join(cwd, target))
            elif name in ASSIGNING_BUILTINS and local_change:
                hcom_set(rest[1:], shell, shell.copy())
            elif name == 'unset' and '-f' not in rest[1:] and local_change:
                for key in rest[1:]:
                    shell.pop(key, None)
        elif local_change and plain and all(ASSIGNMENT.match(word) for word in plain):
            hcom_set(plain, shell, shell.copy())
        piped_text = (
            '\n'.join(rest[1:]) if token == ('|',) and rest and name in ('echo', 'printf') else ''
        )
        in_pipeline = token == ('|',)
        for word in words:
            if {'$(', '`'} & word.live:
                for script in substitutions(word):
                    if problem := hcom_problem(script, cwd, live, shell, depth + 1):
                        return problem
        opening = token == ('(',) or token == ('`',) and not in_backticks
        if token == ('`',):
            in_backticks = not in_backticks
        if opening:
            scopes.append((cwd, shell.copy()))
        elif token in ((')',), ('`',)) and scopes:
            cwd, shell = scopes.pop()
        words = []
    return None


def file_text(path, limit=SCRIPT_MAX_BYTES):
    try:
        with open(path, errors='replace') as handle:
            return handle.read(limit)
    except OSError:
        return ''


def unit_dirs():
    home = Path.home()
    config = Path(os.environ.get('XDG_CONFIG_HOME') or home / '.config')
    return [str(p) for p in (config / 'systemd/user', home / '.local/share/systemd/user',
                             Path('/etc/systemd/user'), Path('/etc/systemd/system'))]


def schedule_places():
    return [*unit_dirs(), '/etc/cron.d', '/etc/crontab', '/var/spool/cron']


def vm_unit(unit, place):
    """True when a systemd unit powers a VM: by the unit files behind it (a timer with its
    service), or by its name when no unit file is found. The vm watcher is the exception."""
    name = os.path.basename(unit)
    stem = name[:-len(name.rsplit('.', 1)[-1]) - 1] if name.endswith(UNIT_SUFFIXES) else name
    if stem == VM_WATCH_UNIT:
        return False
    files = [unit] if '/' in unit else [os.path.join(d, stem + s) for d in unit_dirs()
                                        for s in UNIT_SUFFIXES]
    texts = [file_text(f) for f in files if os.path.isfile(f)]
    return any(place.terms.search(t) for t in texts) if texts else bool(place.terms.search(name))


def schedule_problem(words, rest, name, command, folder, place):
    """The kind of VM power schedule a simple command sets up, or None."""
    runner = next((i for i, w in enumerate(words) if os.path.basename(w) == 'systemd-run'), None)
    if runner is not None:
        args = words[runner + 1:]
        if '--scope' not in args and place.terms.search(' '.join(args)):
            return 'systemd service or timer'
    if name == 'systemctl':
        args = operands(rest, SYSTEMCTL_VALUE_OPTIONS)
        if args and args[0] in SYSTEMCTL_STARTS and any(vm_unit(u, place) for u in args[1:]):
            return 'systemd service or timer'
    if name in ('at', 'batch'):
        files = [rest[i + 1] for i, w in enumerate(rest[:-1]) if w == '-f']
        texts = [command, *(file_text(p) for p in (resolve_path(f, folder) for f in files) if p)]
        if any(place.terms.search(t) for t in texts):
            return 'job with at'
    if name == 'crontab':
        files = operands(rest, {'-u'})
        if any(w in ('-l', '-r', '-e') for w in rest[1:]) and not files:
            return None
        texts = [command, *(file_text(p) for p in (resolve_path(f, folder) for f in files) if p)]
        if any(place.terms.search(t) for t in texts):
            return 'crontab entry'
    return None


def operands(rest, value_options=()):
    """The words after a command name that are not options or the values of value_options."""
    found, skip = [], False
    for word in rest[1:]:
        if skip:
            skip = False
        elif word.startswith('-'):
            skip = word in value_options
        else:
            found.append(word)
    return found


def written_paths(rest, name, folder):
    """(paths a command may delete or move away, paths it writes) from its words; a path
    the hook cannot resolve is left out."""
    moved, writes = word_paths(rest, name, folder)
    return [p for p in moved if p], [p for p in writes if p]


def word_paths(rest, name, folder):
    """written_paths before unresolved paths are dropped."""
    args = [w for w in rest[1:] if not w.startswith('-')]
    if name == 'gio' and args[:1] == ['trash']:
        return [resolve_path(w, folder) for w in args[1:]], []
    if name in DESTROY_TOOLS:
        return [resolve_path(w, folder) for w in args], []
    if name in WRITE_TOOLS:
        return [], [resolve_path(w, folder) for w in args]
    if name in IN_PLACE_TOOLS and any(
            w == '--in-place' or w.startswith('--in-place=')
            or re.fullmatch(r'-[A-Za-z]*i\S*', w) for w in rest[1:]):
        return [], [resolve_path(w, folder) for w in args]
    if name == 'dd':
        return [], [resolve_path(w[3:], folder) for w in rest[1:] if w.startswith('of=')]
    if name in COPY_TOOLS or name == 'mv':
        target = next((rest[i + 1] for i, w in enumerate(rest[:-1]) if w == '-t'), None)
        target = target or next((w.split('=', 1)[1] for w in rest
                                 if w.startswith('--target-directory=')), None)
        sources = args if target else args[:-1]
        dest = target or (args[-1] if len(args) > 1 else None)
        if dest is None:
            return [], []
        dest = resolve_path(dest, folder)
        writes = [dest] + ([os.path.join(dest, os.path.basename(s.rstrip('/'))) for s in sources]
                           if dest else [])
        moved = [resolve_path(s, folder) for s in sources] if name == 'mv' else []
        return moved, writes
    return [], []


def docker_command(rest):
    """(subcommand, its args) of docker past global options, `docker container X` read as X;
    ('compose', args) for docker compose and docker-compose; (None, []) otherwise."""
    name = os.path.basename(rest[0]) if rest else ''
    if name == 'docker-compose':
        return 'compose', rest[1:]
    if name != 'docker':
        return None, []
    args = rest[1:]
    while args and args[0].startswith('-'):
        args = args[2:] if args[0] in DOCKER_VALUE_OPTIONS else args[1:]
    if args[:1] == ['container']:
        args = args[1:]
    return (args[0], args[1:]) if args else (None, [])


def compose_problem(args, folder, place):
    """(message, fields) for docker compose acting on a VM, or None."""
    files, project, i = [], None, 0
    while i < len(args) and args[i].startswith('-'):
        flag, eq, value = args[i].partition('=')
        if flag in COMPOSE_VALUE_OPTIONS:
            if not eq:
                i += 1
                value = args[i] if i < len(args) else ''
            if flag in ('-f', '--file'):
                files.append(resolve_path(value, folder))
            elif flag == '--project-directory':
                project = resolve_path(value, folder)
        i += 1
    action = args[i] if i < len(args) else ''
    if action not in COMPOSE_ACTIONS:
        return None
    files = [f for f in files if f]
    project = project or (os.path.dirname(files[0]) if files else str(folder))
    files = files or [os.path.join(project, f) for f in COMPOSE_FILES]
    hit = next((w for w in args[i + 1:] if w in place.containers), None)
    if hit:
        return power_message(hit, place)
    if within(project, place.root) or within(project, place.old):
        return VM_POWER_MESSAGE, {'container': f'the compose project in {project}',
                                  'machine': os.path.basename(project)}
    if action in COMPOSE_STARTS and any('/dev/kvm' in file_text(f) for f in files):
        return VM_RUN_MESSAGE, {'what': 'docker compose ' + action}
    return None


def create_problem(args, folder, place):
    """The reason a docker create with /dev/kvm is not the sanctioned new-machine path, or None."""
    name, mounts, i = None, [], 0
    while i < len(args):
        word = args[i]
        flag, eq, value = word.partition('=')
        if flag in ('--name', '-v', '--volume', '--mount') and not eq:
            i += 1
            value = args[i] if i < len(args) else ''
        elif word.startswith('-v') and not word.startswith('--') and len(word) > 2:
            flag, value = '-v', word[2:]
        if flag == '--name':
            name = value
        elif flag in ('-v', '--volume') and ':' in value:
            mounts.append(value.split(':', 1)[0])
        elif flag == '--mount':
            fields = dict(part.partition('=')[::2] for part in value.split(','))
            source = fields.get('source') or fields.get('src')
            if fields.get('type', 'volume') != 'tmpfs' and source:
                mounts.append(source)
        i += 1
    machine = place.containers.get(name)
    if machine is None:
        return f'container name {name or "(none given)"} is not on the machine list.'
    caller = os.environ.get('HCOM_INSTANCE_NAME', '').strip()
    if not caller:
        return ('there is no HCOM name (HCOM_INSTANCE_NAME) to check you against the borrower; '
                'run it from an agent started under HCOM.')
    lease = place.leases.get(machine)
    if not lease:
        return f'nobody has borrowed {machine}.'
    if lease.get('borrower') != caller or lease.get('human'):
        return f'{machine} is borrowed by {lease.get("borrower")}, not by you ({caller}).'
    allowed = os.path.join(place.root, str(place.machines[machine].get('folder') or machine))
    for source in mounts:
        if source.startswith('/dev/'):
            continue
        path = resolve_path(source, folder) if source.startswith(('/', '~', '.', '$')) else None
        if not path or not within(path, allowed):
            return f'it mounts {source}; it may use mounts only under {allowed}/.'
    return None


def human_flag(rest):
    """The user-only flag or action a vm command uses, or None. The vm command is `vm`, or
    vm.py run directly or by python or uv."""
    first = os.path.basename(rest[0]) if rest else ''
    start = 0 if first in ('vm', 'vm.py') else next(
        (i for i, w in enumerate(rest) if os.path.basename(w) == 'vm.py'), None) \
        if first.startswith(INTERPRETERS) else None
    if start is None:
        return None
    args = rest[start + 1:]
    for word in args:
        flag = word.split('=', 1)[0]
        if len(flag) >= 4 and '--human'.startswith(flag):  # argparse takes --hu for --human
            return '--human'
    action = operands(['vm', *args], {'--root'})
    return 'vm reclaim' if action[:1] == ['reclaim'] else None


def search_patterns(rest):
    """The pattern words of a grep-like search: the -e values, else the first operand."""
    if not rest or os.path.basename(rest[0]) not in SEARCH_TOOLS:
        return []
    given = [rest[i + 1] for i, w in enumerate(rest[:-1]) if w in ('-e', '--regexp')]
    return given or operands(rest, {'-e', '--regexp', '-f', '--file', '-g', '--glob', '-t',
                                     '--type', '-A', '-B', '-C', '-m', '--max-count'})[:1]


def old_folder_problem(words, folder, place, skip=()):
    """(message, fields) for a word naming a path in the old ~/vm-busi folder, or None.
    Words in skip are text (a search pattern), not paths."""
    for word in words:
        if any(c.isspace() for c in word) or word in skip:
            continue  # text, such as a commit message
        out = OUT_REDIRECT.fullmatch(word)
        candidates = [word, out.group('target')] if out else [word]
        if '=' in word:
            candidates.append(word.split('=', 1)[1])
        if word.startswith('-') and len(word) > 2 and not word.startswith('--'):
            candidates.append(word[2:])
        for text in candidates:
            path_like = '/' in text or text.startswith(('~', '.', '$'))
            if not path_like and not within(str(folder), place.old):
                continue
            path = resolve_path(text, folder)
            if path and within(path, place.old) and (path_like or os.path.lexists(path)):
                return VM_OLD_MESSAGE, old_folder_fields(path, place)
    return None


def old_folder_fields(path, place):
    rel = os.path.relpath(path, place.old)
    first = '' if rel == '.' else rel.split('/')[0]
    rest = '' if rel == '.' else '/' + rel
    hint = next((h for names, h in VM_OLD_HINTS if first in names),
                VM_OLD_MOVED if first else VM_OLD_FALLBACK)
    if first == 'browser':
        rest = rest[len('/browser'):]
    return {'path': path, 'old': OLD_VM_FOLDER,
            'hint': hint.format(root=place.root, rest=rest, vm=VM_COMMAND)}


def power_message(container, place):
    """The block for a docker power action on a listed VM container."""
    return VM_POWER_MESSAGE, {'container': container, 'machine': place.containers[container]}


def find_problem(rest, folder, place):
    """The vm state file a find deletes or changes, by its start folders and its -name and
    -path tests, or None."""
    changing = '-delete' in rest or any(
        w in ('-exec', '-execdir', '-ok') and os.path.basename(n) in DESTROY_TOOLS | WRITE_TOOLS
        | IN_PLACE_TOOLS | {'mv'} for w, n in zip(rest, rest[1:]))
    if not changing:
        return None
    words = rest[1:]
    while words and words[0] in ('-H', '-L', '-P'):
        words = words[1:]
    starts = list(itertools.takewhile(lambda w: not w.startswith(('-', '(', '!')), words))
    starts = [resolve_path(w, folder) for w in starts] or [str(folder)]

    def patterns(flags):
        """(pattern, ignore case) of each test in flags; -i tests ignore case."""
        return [(n.lower() if w.startswith('-i') else n, w.startswith('-i'))
                for w, n in zip(rest, rest[1:]) if w in flags]

    def matches(pattern, text):
        return fnmatch.fnmatchcase(text.lower() if pattern[1] else text, pattern[0])

    names = patterns(('-name', '-iname'))
    paths = patterns(('-path', '-ipath', '-wholename', '-iwholename'))
    return next((state for state in sorted(place.states)
                 if any(start and within(state, start) for start in starts)
                 and all(matches(n, os.path.basename(state)) for n in names)
                 and all(matches(p, state) for p in paths)), None)


def emulator_start(rest):
    """The AVD name (or a placeholder) when a simple command starts an Android emulator:
    the SDK `emulator` launcher given an AVD, or a `qemu-system-*` engine given an AVD or run
    from an SDK emulator folder. None otherwise (`emulator -list-avds`, Docker's qemu...)."""
    program = rest[0] if rest else ''
    name = os.path.basename(program)
    if name != 'emulator' and not name.startswith('qemu-system-'):
        return None
    if name == 'emulator' and len(rest) > 1 and rest[1].startswith('@') and len(rest[1]) > 1:
        return rest[1][1:]
    for i, word in enumerate(rest[1:], 1):
        if word == '-avd':
            return rest[i + 1] if i + 1 < len(rest) else '<name>'
        if word.startswith('-avd='):
            return word[len('-avd='):] or '<name>'
    if name.startswith('qemu-system-') and '/emulator/' in program:
        return '<name>'
    return None


def adb_options(args):
    """({option: [values]}, command word or None, the words after it) for the words after
    `adb`. A flag's value is None; parsing stops at the first word that is not an option."""
    found, i = {}, 0
    while i < len(args):
        word = args[i]
        if word in ADB_NO_SERVER or not word.startswith('-'):
            return found, word, args[i + 1:]
        if word.startswith('--'):
            name, eq, attached = word.partition('=')
            attached = attached if eq else None
        elif word[:2] in ADB_VALUE_OPTIONS:
            name, attached = word[:2], word[2:] or None
        else:
            name, attached = word, None
        if name in ADB_VALUE_OPTIONS or name in ADB_LONG_VALUE_OPTIONS:
            if attached is None:
                attached = args[i + 1] if i + 1 < len(args) else ''
                i += 1
            found.setdefault(name, []).append(attached)
        else:
            found.setdefault(word, []).append(None)
        i += 1
    return found, None, []


def local_target(target):
    """The port (None when not given) of an `adb connect`/`adb pair` target on this host:
    loopback, unspecified (0.0.0.0, ::), localhost or this host's own name; False otherwise,
    and for targets the text does not show (`$HOST`)."""
    host, port = target, None
    if target.startswith('['):
        host, _, tail = target[1:].partition(']')
        port = tail[1:] if tail.startswith(':') else None
    else:
        try:
            ipaddress.ip_address(target)  # a bare IPv6 address such as ::1
        except ValueError:
            if ':' in target:
                host, port = target.rsplit(':', 1)
    host = host.lower().rstrip('.')
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        try:  # shorthand IPv4 the resolver also reads: 127.1, 0, 2130706433, 0x7f.1
            address = ipaddress.ip_address(socket.inet_aton(host))
        except OSError:
            address = None
    if address is not None:
        address = getattr(address, 'ipv4_mapped', None) or address
        local = address.is_loopback or address.is_unspecified
    else:
        name = socket.gethostname().lower()
        local = host in ADB_LOCAL_NAMES or host.endswith('.localhost') \
            or host in (name, name.split('.')[0])
    if not local:
        return False
    return int(port) if port and port.isdigit() else None


def port_in_text(text):
    """The port of -P 5700 or the last :5700 of an -L socket such as tcp:localhost:5700;
    None when the text gives no number (a variable, a unix socket)."""
    tail = (text or '').rsplit(':', 1)[-1]
    return int(tail) if tail.isdigit() else None


def statement_assignments(words):
    """{name: value} the words of a statement set: prefix assignments (`X=1 adb`, `env X=1
    adb`), a statement of assignments, and export/declare/typeset/readonly/local arguments
    (value None for `export X`, which exports a value the text does not show)."""
    plain, _ = split_redirections(words)
    rest = after_prefixes(plain)
    found = {}
    for word in plain[:len(plain) - len(rest)]:
        if ASSIGNMENT.match(word):
            name, value = word.split('=', 1)
            found[name] = value
    if rest and os.path.basename(rest[0]) in ASSIGNING_BUILTINS:
        for word in rest[1:]:
            if not word.startswith('-'):
                name, eq, value = word.partition('=')
                found[name] = value if eq else found.get(name)
    return found


def adb_problem(rest, settings, place, remote=False):
    """(message, fields) for a direct adb command the six steps of #824 block, or None.
    settings are the variables the whole command text sets (host-guard sees only the text).
    remote: adb run on another vm host over ssh (#846), where only reaching an emulator or a
    lease's server is blocked; that host's default server has no phones of the user."""
    if not rest or os.path.basename(rest[0]) != 'adb':
        return None
    options, verb, args = adb_options(rest[1:])
    # 1. usages that never reach a server
    if verb is None or verb in ADB_NO_SERVER:
        return None
    # 2. an emulator or a lease's own server: only through vm adb
    serials = options.get('-s', []) or [settings.get('ANDROID_SERIAL') or '']
    ports = [('-P', v, port_in_text(v)) for v in options.get('-P', [])]
    ports += [('-L', v, port_in_text(v)) for v in options.get('-L', [])]
    ports += [(name, settings[name], port_in_text(settings[name]))
              for name in ('ANDROID_ADB_SERVER_PORT', 'ADB_SERVER_SOCKET') if settings.get(name)]
    emulator = next((s for s in serials if s.startswith('emulator-')), None)
    leased = next(((name, value, port) for name, value, port in ports
                   if port in place.adb_ports), None)
    if emulator or '-e' in options or leased:
        if emulator:
            what = f'`-s {emulator}`' if options.get('-s') else f'`ANDROID_SERIAL={emulator}`'
            avd = place.serials.get(emulator)
        elif leased:
            name, value, port = leased
            what = f'`{name} {value}`' if name.startswith('-') else f'`{name}={value}`'
            avd = place.adb_ports.get(port)
        else:
            what, avd = '`-e` (the only emulator)', None
        return ADB_LEASE_MESSAGE, {'what': what, 'avd': avd or '<name>'}
    # an address on this host is where the borrowed emulators listen; the default server
    # must never see them (with or without -s)
    if verb in ADB_ATTACH_COMMANDS and args:
        port = local_target(args[0])
        if port is not False:
            avd = place.serials.get(f'emulator-{port - 1}') if port else None
            if remote:
                return ADB_LEASE_MESSAGE, {'what': f'`adb {verb} {args[0]}`', 'avd': avd or '<name>'}
            return ADB_LOCAL_MESSAGE, {'verb': verb, 'target': args[0], 'avd': avd or '<name>'}
    if remote:  # a serial such as 127.0.0.1:5603 is an emulator's adb port there
        for serial in serials:
            port = local_target(serial) if ':' in serial else False
            if port and place.owner(port):
                return ADB_LEASE_MESSAGE, {'what': f'`-s {serial}`', 'avd': '<name>'}
        return None
    # 3. stopping, starting or resetting the default server
    if verb in ADB_SERVER_COMMANDS:
        return ADB_SERVER_MESSAGE, {'verb': verb}
    # 4./5. only against the default server with its default settings
    changes = [f'`{flag}`' for flag in ('-H', '-L', '-a') if flag in options]
    changes += [f'`-P {v}`' for v in options.get('-P', []) if port_in_text(v) != DEFAULT_ADB_PORT]
    changes += [f'`{name}`' for name in ADB_SETTING_VARS if name in settings]
    if changes:
        return ADB_SETTINGS_MESSAGE, {'what': ', '.join(changes), 'avd': '<name>'}
    if options.get('-s') or settings.get('ANDROID_SERIAL') or verb == 'devices':
        return None
    # 6. anything else against the default server without a serial
    return ADB_SERIAL_MESSAGE, {'avd': '<name>'}


def vm_statement_problem(words, folder, command, place, settings):
    """(message, fields) for one simple command that goes around vm borrowing, or None.
    settings are the variables the whole command text sets (see adb_problem)."""
    plain, targets = split_redirections(words)
    rest = after_prefixes(plain)
    name = os.path.basename(rest[0]) if rest else ''
    found = ssh_problem(after_prefixes(words), folder, command, place)  # with its `<` inputs
    if found:
        return found
    found = old_folder_problem(words, folder, place, search_patterns(rest))
    if found:
        return found
    avd = emulator_start(rest)
    if avd:
        return VM_EMULATOR_MESSAGE, {'avd': avd}
    found = adb_problem(rest, settings, place)
    if found:
        return found
    if name == 'vmctl':
        return VM_OLD_MESSAGE, {**old_folder_fields(os.path.join(place.old, 'vmctl'), place),
                                'path': 'vmctl'}
    flag = human_flag(rest)
    if flag:
        return VM_HUMAN_MESSAGE, {'flag': flag}
    state = find_problem(rest, folder, place) if name == 'find' else None
    if state:
        return VM_STATE_MESSAGE, {'path': state}
    moved, writes = written_paths(rest, name, folder)
    writes = [p for p in (*writes, *(resolve_path(t, folder) for t in targets)) if p]
    for path in moved:
        hits = path_hits(path, place.destroy)
        if hits:
            return VM_STATE_MESSAGE, {'path': hits[0]}
    for path in writes:
        hits = path_hits(path, place.states)
        if hits:
            return VM_STATE_MESSAGE, {'path': hits[0]}
    kind = schedule_problem(plain, rest, name, command, folder, place)
    if kind is None and any(any(within(p, d) for d in schedule_places())
                            and os.path.basename(p).split('.')[0] != VM_WATCH_UNIT
                            for p in writes):
        sources = [resolve_path(w, folder) for w in rest[1:-1] if not w.startswith('-')]
        if any(place.terms.search(t) for t in [command, *(file_text(p) for p in sources if p)]):
            kind = 'systemd unit or cron entry'
    if kind:
        return VM_SCHEDULE_MESSAGE, {'kind': kind}
    sub, args = docker_command(rest)
    if sub == 'compose':
        return compose_problem(args, folder, place)
    hit = next((w for w in args if w in place.containers), None)
    restart = next((w.split('=', 1)[1] if '=' in w else args[i + 1] if i + 1 < len(args) else ''
                    for i, w in enumerate(args) if w.split('=', 1)[0] == '--restart'), 'no')
    if hit and (sub in DOCKER_POWER or sub == 'update' and restart != 'no'):
        return power_message(hit, place)
    if sub in ('run', 'create') and any('/dev/kvm' in w for w in args):
        if sub == 'run':
            return VM_RUN_MESSAGE, {'what': 'docker run'}
        why = create_problem(args, folder, place)
        if why:
            return VM_CREATE_MESSAGE, {'why': why}
    return None


# ---------------------------------------------------------------- vm hosts over ssh (#846)
#
# Machines may run on another host (hosts.index.json, #843), which vm drives over ssh. An
# agent reaches them only through vm: no docker, emulator or adb over ssh against what vm
# manages there, no forward of its own to or onto a port vm manages there (`vm tunnel` opens
# those), and no dynamic forward through such a host at all.

SSH_PROGRAMS = {'ssh', 'autossh'}
# ssh options that take a value (attached, -L8080:..., or as the next word)
SSH_VALUE_FLAGS = set('BbcDEeFIiJLlmOoPpQRSWw')
# -o keywords this rule reads, as the flag they stand for (keywords are case-insensitive)
SSH_CONFIG_FLAGS = {'localforward': '-L', 'remoteforward': '-R', 'dynamicforward': '-D',
                    'proxyjump': '-J', 'port': '-p'}
# Ports vm hands out on every host: emulator console and adb ports (ANDROID_PORTS, 5600-5699)
# and the lease adb servers (ADB_SERVER_PORTS, 5700-5799) in vm.py; keep in step with it.
VM_HOST_PORT_RANGES = ((range(5600, 5700), 'the Android emulator ports'),
                       (range(5700, 5800), 'the Android lease adb server ports'))
SSH_OVER = 'Blocked (on vm host `{host}` over ssh): '
VM_TUNNEL_USAGE = ('Reach a VM port there with `vm tunnel <machine>` (`vm borrow` and `vm status` '
                   'print the `ssh -N -L ...` line it runs; `vm tunnel <machine> --close` closes '
                   'it and vm closes it at return or expiry), and operate an emulator there with '
                   '`vm adb android --avd <name> -- <adb args>`. Other ssh use of the host, and '
                   'forwards to ports vm does not manage, stay allowed. ')
SSH_TUNNEL_MESSAGE = ('Blocked: `{flag} {spec}` {what} port {port} on vm host `{host}`, which vm '
                      'manages ({owner}). A forward you open yourself stays up after the lease '
                      'ends and then reaches whoever borrows that machine next. '
                      + VM_TUNNEL_USAGE + VM_USAGE)
SSH_SOCKET_MESSAGE = ('Blocked: `{flag} {spec}` forwards to the Docker socket on vm host `{host}`, '
                      'which drives the VM containers there around their borrow records. '
                      + VM_TUNNEL_USAGE + VM_USAGE)
SSH_DYNAMIC_MESSAGE = ('Blocked: `{flag}` opens a dynamic (SOCKS) forward through vm host `{host}`. '
                       'Where it connects is decided only later, so it can reach the ports vm '
                       'manages there. ' + VM_TUNNEL_USAGE + VM_USAGE)
SSH_CREATE_MESSAGE = (SSH_OVER + '{what} with /dev/kvm makes a VM outside vm, which skips the '
                      'host limits and the borrow record. Register a machine there with `vm add '
                      '<machine> --host {host} ...`; vm creates and starts it. ' + VM_USAGE)


def ssh_target(entry):
    """The address an index entry's ssh alias resolves to ({} when vm could not resolve it)."""
    target = entry.get('ssh_target')
    return target if isinstance(target, dict) else {}


def over_ssh(found, host):
    """A local block message reworded for a command run on vm host `host` over ssh."""
    message, fields = found
    assert message.startswith('Blocked: '), message
    return SSH_OVER + message[len('Blocked: '):], {**fields, 'host': host}


class HostView:
    """What vm manages on one registered host: its machines' containers and ports, and the
    Android leases there with their ports and serials."""

    def __init__(self, place, name):
        entry = place.hosts[name]
        self.name = name
        self.names = {n.lower() for n in (name, entry['ssh'], ssh_target(entry).get('hostname'))
                      if isinstance(n, str) and n}
        root = entry.get('vm_root')
        self.root = os.path.normpath(root) if isinstance(root, str) and root.startswith('/') \
            else None
        # where its shell starts: the ssh user's home, else the folder above vm_root
        user = ssh_target(entry).get('user')
        self.home = ('/root' if user == 'root' else f'/home/{user}') if isinstance(user, str) \
            and user else os.path.dirname(self.root) if self.root else '/'

        self.containers, self.ports, self.adb_ports, self.serials = {}, {}, {}, {}
        for machine, m in place.machines.items():
            if m.get('host', 'local') != name:
                continue
            if isinstance(m.get('container'), str):
                self.containers[m['container']] = machine
            for label, port in (m.get('ports') or {}).items() \
                    if isinstance(m.get('ports'), dict) else ():
                if type(port) is int:
                    self.ports[port] = f'`{machine}` {label}, `vm tunnel {machine}`'
        for key, lease in place.leases.items():
            if lease.get('host') != name:
                continue
            avd = lease.get('avd') or key.partition(':')[2] or '<name>'
            if isinstance(lease.get('serial'), str):
                self.serials[lease['serial']] = avd
            if type(lease.get('port')) is int:
                self.ports[lease['port']] = f'the console of emulator {avd}'
                self.ports[lease['port'] + 1] = f'the adb port of emulator {avd}'
            if type(lease.get('adb_port')) is int:
                self.adb_ports[lease['adb_port']] = avd
                self.ports[lease['adb_port']] = f'the adb server of the lease on {avd}'
        # a server port vm may hand out next counts as a lease's too
        self.adb_ports.update({p: None for p in VM_HOST_PORT_RANGES[1][0]
                               if p not in self.adb_ports})

    def owner(self, port):
        """Why vm manages this port on the host, or None."""
        if port in self.ports:
            return self.ports[port]
        return next((label for ports, label in VM_HOST_PORT_RANGES if port in ports), None)

    def path(self, local):
        """A path read as on this host: the local home that `~` became is the host's home."""
        home = str(Path.home())
        return self.home + local[len(home):] if within(local, home) and home != self.home \
            else local

    def means_itself(self, host):
        """True when a forward's host part means this host itself (loopback, unspecified,
        localhost, its own names) or is not shown in the text ($VAR)."""
        text = host.strip('[]').lower().rstrip('.')
        if not text or '$' in text or '`' in text or text in self.names:
            return True
        if text in ADB_LOCAL_NAMES or text.endswith('.localhost'):
            return True
        try:
            address = ipaddress.ip_address(text)
        except ValueError:
            try:
                address = ipaddress.ip_address(socket.inet_aton(text))
            except OSError:
                return False
        address = getattr(address, 'ipv4_mapped', None) or address
        return address.is_loopback or address.is_unspecified


def ssh_input(words, folder):
    """(words without redirections, the texts fed to stdin by `< file` and `<<< text`)."""
    kept, texts, i = [], [], 0
    while i < len(words):
        word = words[i]
        match = REDIRECTION.fullmatch(word)
        if not match:
            kept.append(word)
            i += 1
            continue
        operator, target = word[:len(word) - len(match.group('target'))], match.group('target')
        if not target and i + 1 < len(words):
            i += 1
            target = words[i]
        if operator.lstrip('0') == '<<<':
            texts.append(target)
        elif operator.lstrip('0') == '<':
            path = resolve_path(target, folder)
            texts.append(file_text(path) if path else '')
        i += 1
    return kept, texts


def ssh_options(rest):
    """([(flag, value)], destination or None, remote command words) of an ssh or autossh
    command. Options may follow the destination, as OpenSSH reads them; -o keywords this rule
    reads come back as their flag."""
    args = rest[1:]
    if os.path.basename(rest[0]) == 'autossh':
        while args[:1] and args[0].startswith('-M'):
            args = args[1:] if len(args[0]) > 2 else args[2:]
    options, destination, i = [], None, 0
    while i < len(args):
        word = args[i]
        if word == '--':
            tail = args[i + 1:]
            if destination is None and tail:
                destination, tail = tail[0], tail[1:]
            return options, destination, tail
        if word.startswith('-') and len(word) > 1:
            for j, char in enumerate(word[1:], 1):
                if char not in SSH_VALUE_FLAGS:
                    options.append(('-' + char, None))
                    continue
                value = word[j + 1:]
                if not value:
                    i += 1
                    value = args[i] if i < len(args) else ''
                if char == 'o':  # `-o Key=value` or `-o 'Key value'`
                    match = re.match(r'(\w+)\s*(?:=\s*|\s+)(.*)', value.strip(), re.S)
                    key, value = (match.group(1), match.group(2)) if match else (value, '')
                    flag = SSH_CONFIG_FLAGS.get(key.lower())
                    if flag in ('-L', '-R'):  # `LocalForward 8080 127.0.0.1:8006`
                        value = re.sub(r'\s+', ':', value.strip(), count=1)
                    options.append((flag or '-o', value if flag else key))
                else:
                    options.append(('-' + char, value))
                break
        elif destination is None:
            destination = word
        else:
            return options, destination, args[i:]
        i += 1
    return options, destination, []


def ssh_address(text, port=None, jump=False):
    """(host, port) of an ssh destination or jump: [user@]host, [user@]host:port in a jump,
    or ssh://[user@]host[:port]. port is an int or None."""
    uri = text.startswith('ssh://')
    text = text[len('ssh://'):].rstrip('/') if uri else text
    host = text.rsplit('@', 1)[-1]
    if not (uri or jump):
        given = None
    elif host.startswith('['):
        host, _, tail = host[1:].partition(']')
        given = tail[1:] if tail.startswith(':') else None
    elif host.count(':') == 1:
        host, given = host.split(':')
    else:
        given = None
    given = given if given is not None else port
    return host, int(given) if str(given or '').isdigit() else None


def registered_host(host, port, place):
    """The registered host an ssh destination reaches: its ssh alias, or the hostname (and
    port, when given) the alias resolves to; None otherwise."""
    lower = host.lower()
    for name, entry in place.hosts.items():
        if lower == entry['ssh'].lower():
            return name
        target = ssh_target(entry)
        if isinstance(target.get('hostname'), str) and lower == target['hostname'].lower() \
                and (port is None or port == target.get('port', 22)):
            return name
    return None


def forward_fields(spec):
    """The colon-separated fields of a forward spec, [IPv6] kept whole without brackets;
    a spec with no colon may use / as OpenSSH allows."""
    if ':' not in spec and '/' in spec and not spec.startswith('/'):
        return spec.split('/')
    fields, field, depth = [], '', 0
    for char in spec:
        depth += {'[': 1, ']': -1}.get(char, 0)
        if char == ':' and not depth:
            fields.append(field)
            field = ''
        else:
            field += char
    fields.append(field)
    return [f[1:-1] if f.startswith('[') and f.endswith(']') else f for f in fields]


def port_number(text):
    return int(text) if text.isdigit() else None


def forward_problem(flag, spec, view):
    """(message, fields) for a -L, -R or -W forward to or onto a port vm manages on the host,
    or a -L to its Docker socket; None otherwise."""
    fields = forward_fields(spec)
    if flag == '-R':
        # [bind:]port[:...] or remote_socket:...; the first number is where the host listens
        listen = fields[1] if len(fields) == 4 or len(fields) == 2 and fields[1].isdigit() \
            else fields[0]
        port, what = port_number(listen), 'makes the host listen on'
    else:
        if flag == '-L' and len(fields) == 2 and 'docker' in os.path.basename(fields[1]):
            return SSH_SOCKET_MESSAGE, {'flag': flag, 'spec': spec, 'host': view.name}
        if len(fields) < 2 or flag == '-L' and len(fields) < 3:
            return None
        host, port, what = fields[-2], port_number(fields[-1]), 'forwards to'
        if not view.means_itself(host):
            return None
    owner = view.owner(port) if port is not None else None
    if owner is None:
        return None
    return SSH_TUNNEL_MESSAGE, {'flag': flag, 'spec': spec, 'what': what, 'port': port,
                                'host': view.name, 'owner': owner}


def compose_folders(args, folder):
    """The folders a docker compose command names: its own, -f files' and --project-directory."""
    found, i = [str(folder)], 0
    while i < len(args) and args[i].startswith('-'):
        flag, eq, value = args[i].partition('=')
        if flag in COMPOSE_VALUE_OPTIONS and not eq:
            i += 1
            value = args[i] if i < len(args) else ''
        path = resolve_path(value, folder) if flag in ('-f', '--file', '--project-directory') \
            else None
        if path:
            found.append(path if flag == '--project-directory' else os.path.dirname(path))
        i += 1
    return found


def remote_problem(words, folder, view, settings):
    """(message, fields) for one simple command run on a vm host over ssh that goes around
    vm: starting an emulator, adb reaching an emulator or a lease's server, docker power
    actions on its VM containers or on a compose project under its vm_root, or docker
    run/create with /dev/kvm. None otherwise."""
    plain, _ = split_redirections(words)
    rest = after_prefixes(plain)
    found = None
    avd = emulator_start(rest)
    if avd:
        found = VM_EMULATOR_MESSAGE, {'avd': avd}
    found = found or adb_problem(rest, settings, view, remote=True)
    sub, args = docker_command(rest)
    if not found and sub == 'compose' and COMPOSE_ACTIONS & set(args) and view.root:
        inside = next((view.path(f) for f in compose_folders(args, folder)
                       if within(view.path(f), view.root)), None)
        if inside:
            found = VM_POWER_MESSAGE, {'container': f'the compose project in {inside}',
                                       'machine': os.path.basename(inside)}
    hit = next((w for w in args if w in view.containers), None)
    restart = next((w.split('=', 1)[1] if '=' in w else args[i + 1] if i + 1 < len(args) else ''
                    for i, w in enumerate(args) if w.split('=', 1)[0] == '--restart'), 'no')
    if not found and hit and (sub in DOCKER_POWER or sub == 'update' and restart != 'no'
                              or sub == 'compose' and COMPOSE_ACTIONS & set(args)):
        found = power_message(hit, view)
    if not found and sub in ('run', 'create') and any('/dev/kvm' in w for w in args):
        return SSH_CREATE_MESSAGE, {'what': 'docker ' + sub, 'host': view.name}
    return over_ssh(found, view.name) if found else None


def remote_text_problem(text, view):
    """The block for shell text run on a vm host, or None. The folder of each statement is
    followed from the host's home and only compared with its vm_root."""
    statements = list(vm_statements(text, view.home))
    settings = text_settings(statements)
    return next(filter(None, (remote_problem(words, folder, view, settings)
                              for words, folder in statements)), None)


def ssh_problem(rest, folder, command, place):
    """(message, fields) for an ssh command to a registered vm host that goes around vm (see
    the section comment), or None."""
    if not rest or os.path.basename(rest[0]) not in SSH_PROGRAMS or not place.hosts:
        return None
    words, stdin = ssh_input(rest, folder)
    options, destination, remote = ssh_options(words)
    if destination is None or any(flag in ('-G', '-V') for flag, _ in options):
        return None  # prints configuration or the version; connects nowhere
    port = next((v for f, v in reversed(options) if f == '-p'), None)
    hops = [ssh_address(j, jump=True) for f, v in options if f == '-J'
            for j in v.split(',') if j and j != 'none']
    hops.append(ssh_address(destination, port))
    # a hop reached through a registered host: is it a port vm manages there?
    for (jump, jump_port), (host, hop_port) in zip(hops, hops[1:]):
        name = registered_host(jump, jump_port, place)
        if name:
            view = HostView(place, name)
            owner = view.owner(hop_port) if view.means_itself(host) and hop_port else None
            if owner:
                spec = next(v for f, v in options if f == '-J')
                return SSH_TUNNEL_MESSAGE, {'flag': '-J', 'spec': spec, 'what': 'reaches',
                                            'port': hop_port, 'host': name, 'owner': owner}
    name = registered_host(*hops[-1], place)
    if not name:
        return None
    view = HostView(place, name)
    for flag, value in options:
        if flag == '-D':
            return SSH_DYNAMIC_MESSAGE, {'flag': f'-D {value}', 'host': name}
        if flag in ('-L', '-R', '-W') and value:
            found = forward_problem(flag, value, view)
            if found:
                return found
    text = ' '.join(remote)  # ssh joins the words with spaces for the remote shell
    found = remote_text_problem(text, view) if text else None
    if found:
        return found
    tokens = [t for t in shell_tokens(text) if isinstance(t, str)]
    inner = after_prefixes(tokens)
    if tokens and not (inner and os.path.basename(inner[0]) in SHELLS
                       and shell_script(inner) is None):
        return None
    # the remote shell reads its script from stdin: a file, a here-string or a heredoc
    # opened in an ssh statement (-n and -f give it /dev/null instead)
    def opened_here(match):
        """True when the heredoc's opener line ends in this ssh command's statement."""
        line = command[command.rfind('\n', 0, match.start()) + 1:match.start()]
        words = list(itertools.takewhile(lambda t: isinstance(t, str),
                                         reversed(shell_tokens(line))))[::-1]
        found = after_prefixes(words)
        return bool(found) and os.path.basename(found[0]) in SSH_PROGRAMS \
            and ssh_options(ssh_input(found, folder)[0])[1] == destination

    bodies = [m.group(0).split('\n', 1)[1].rsplit('\n', 1)[0]
              for m in HEREDOC.finditer(command) if opened_here(m)]
    if {'-n', '-f'} & set(dict(options)):
        stdin, bodies = [], []
    for body in [*stdin, *bodies]:
        found = remote_text_problem(body, view)
        if found:
            return found
    return None


def text_settings(statements):
    """What the whole text sets, since an export or an env prefix may sit in another
    statement than the command it changes."""
    settings = {}
    for words, _ in statements:
        for name, value in statement_assignments(words).items():
            if value is not None or name not in settings:
                settings[name] = value
    return settings


def vm_problem(command, cwd):
    """The block message for a shell command that goes around vm borrowing, or None."""
    place = VmRegistry()
    statements = list(vm_statements(command, cwd))
    settings = text_settings(statements)
    for words, folder in statements:
        found = vm_statement_problem(words, folder, command, place, settings)
        if found:
            message, fields = found
            return message.format(vm=VM_COMMAND, root=place.root, **fields)
    return None


def vm_file_problem(path, cwd):
    """The block message for a Claude file tool writing vm state or the old folder, or None."""
    if not isinstance(path, str) or not path:
        return None
    place = VmRegistry()
    full = resolve_path(path, cwd) or os.path.normpath(os.path.join(cwd, path))
    if path_hits(full, place.states):
        return VM_STATE_MESSAGE.format(vm=VM_COMMAND, root=place.root, path=full)
    if within(full, place.old):
        return VM_OLD_MESSAGE.format(vm=VM_COMMAND, root=place.root,
                                     **old_folder_fields(full, place))
    return None


# ---------------------------------------------------------------- secret files

LOADER = SCRIPT.parent / 'load-env.py'
LOADER_SH = SCRIPT.parent / 'load-env.sh'
LOADER_COMMAND = shlex.join(['uv', 'run', '--no-project', 'python', str(LOADER)])
LOADER_NAMES = {LOADER.name, LOADER_SH.name, 'load-env'}
# `.env.example` and the like are templates kept in git, not secrets.
SECRET_TEMPLATES = {'example', 'sample', 'template', 'tmpl', 'dist'}
SECRET_DIR = '.keys'
PROC_ENVIRON = re.compile(r'/proc/[^/]+/(?:task/[^/]+/)?environ$')
# Commands that look only at names, sizes, hashes or metadata, delete or move files, or print
# their own arguments: a secret file as their operand prints none of its content.
SECRET_NAME_ONLY = {'ls', 'stat', 'test', '[', '[[', 'file', 'du', 'realpath', 'readlink',
                    'basename', 'dirname', 'touch', 'chmod', 'chown', 'chgrp', 'rm', 'rmdir',
                    'shred', 'trash-put', 'trash', 'unlink', 'echo', 'printf', 'wc', 'mkdir',
                    'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum', 'sha512sum', 'md5sum',
                    'b2sum', 'cksum', 'lsattr', 'getfacl', 'setfacl', 'namei', 'tree', 'exa',
                    'eza', 'true', ':', 'tee', 'shellcheck', 'cd', 'popd'}
# Reading the file on stdin prints nothing of it.
SECRET_STDIN_OK = {'wc', 'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum', 'sha512sum',
                   'md5sum', 'b2sum', 'cksum'}
SECRET_COPIERS = {'cp', 'mv', 'ln', 'install', 'rsync', 'scp'}
GIT_NAME_ONLY = {'add', 'rm', 'mv', 'status', 'check-ignore', 'ls-files', 'restore',
                 'checkout', 'reset', 'update-index', 'check-attr'}
GIT_VALUE_OPTIONS = {'-C', '-c', '--git-dir', '--work-tree', '--namespace'}
SEARCHERS = {'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ack-grep'}
# Short options that take a value (the rest of the cluster, or the next word).
SEARCH_VALUE_SHORT = {'grep': 'efmABCdD', 'rg': 'efgmABCMjtTErd', 'ag': 'ABCGgmp', 'ack': 'ABCm'}
SEARCH_VALUE_LONG = {
    '--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context',
    '--include', '--exclude', '--exclude-dir', '--exclude-from', '--label', '--directories',
    '--devices', '--binary-files', '--group-separator', '--glob', '--iglob', '--max-columns',
    '--threads', '--type', '--type-not', '--encoding', '--replace', '--type-add', '--max-depth',
    '--max-filesize', '--sort', '--sortr', '--pre', '--pre-glob', '--ignore-file',
    '--path-separator', '--colors', '--context-separator', '--field-match-separator',
    '--engine', '--dfa-size-limit', '--regex-size-limit', '--file-search-regex'}
# Short options that print only names or counts; rg -L follows links and prints lines.
SEARCH_LIST_SHORT = {'grep': 'lLqc', 'rg': 'lqc', 'ag': 'lLc', 'ack': 'lLc'}
SEARCH_LIST_LONG = {'--files-with-matches', '--files-without-match', '--quiet', '--silent',
                    '--count', '--count-matches', '--files', '--files-with-match'}
FIND_EXEC = {'-exec', '-execdir', '-ok', '-okdir'}
FIND_NAMES = {'-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename'}
# Programs whose own arguments can hold code that opens a file: scan that text.
CODE_RUNNER = re.compile(r'(?:python[\d.]*|pypy\d*|node|nodejs|bun|deno|perl|ruby|php|'
                         r'[gmn]?awk|sed|uv|uvx|bunx|npx|pnpm|yarn|pipx|lua|Rscript)')
SECRET_IN_TEXT = re.compile(r'(?<![\w.-])[\w./~-]*?(?:\.env(?:\.[\w-]+)*|\.keys(?:/[\w./-]*)?)'
                            r'(?![\w.-])')
DOTENV_IN_TEXT = re.compile(r'\b(?:load_dotenv|dotenv_values|find_dotenv)\s*\('
                            r'|dotenv[\'"]\s*\)\s*\.config\s*\(|dotenv/config')
_STRING = r'''(?:'([^'\\\n]*)'|"([^"\\\n]*)")'''
STRING_LITERAL = re.compile(_STRING)
STRING_RUN = re.compile(_STRING + r'(?:[ \t]*\+?[ \t]*' + _STRING + r')+')
SECRET_SAMPLES = ('.env', '.env.local', 'x.env', SECRET_DIR)
WALK_SKIP = {'.git', 'node_modules', '.venv', 'venv', '__pycache__'}
WALK_BUDGET = 5000
UNCHECKED = '<unchecked>'
RG_TIMEOUT = 5
# rg options that change which files it searches; passed on to `rg --files`.
RG_SELECTION_VALUES = {'-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
                       '--type-add', '-d', '--max-depth', '--ignore-file', '--max-filesize'}
RG_SELECTION_FLAGS = {'--follow', '--no-hidden', '--no-follow', '--one-file-system',
                      '--ignore', '--glob-case-insensitive', '--no-messages'}
ALL = 'all'  # every variable of a secret file was loaded
# git diff/log/show options that replace the patch with names or counts (or print nothing).
GIT_NAME_FLAGS = {'--name-only', '--name-status', '--stat', '--numstat', '--shortstat',
                  '--quiet'}
LOADER_USAGE = ('Load only what you need, without printing it: `{loader} --file {path} NAME... '
                '-- <command>` runs <command> with those variables set and prints only how '
                'many it loaded and which names are missing; `{loader} --file {path} --names` '
                'lists the variable names; a key file with no NAME= lines loads with `--raw '
                'NAME`. In a bash script, `. {loader_sh} --file {path} NAME...` exports them '
                'into that shell. For a password-manager secret use `pd run`. Checking that the '
                'file exists (`test -f`, `ls`, `stat`, `grep -l`) is allowed.')
SECRET_READ_MESSAGE = ('Blocked: this reads the secret file {path}. Its values would land in '
                       'the tool output and go to the model provider (2026-12-08 four keys '
                       'leaked this way through a sed mask that missed). ' + LOADER_USAGE)
SECRET_SEARCH_MESSAGE = ('Blocked: this searches {root} recursively and would print lines of '
                         'the secret file {path}. Leave secret files out: grep `--exclude=.env* '
                         '--exclude=*.env --exclude-dir=.keys`, rg `-g \'!.env*\' -g \'!*.env\' '
                         '-g \'!.keys\'`; listing matching file names (`-l`) is allowed. '
                         + LOADER_USAGE)
SECRET_UNCHECKED_MESSAGE = ('Blocked: this searches {root} recursively, and host-guard could '
                            'not check (more than 5000 entries, or `rg --files` took over 5 s) '
                            'that no secret file (.env, .env.*, *.env, .keys/) is inside. Leave them out: grep '
                            '`--exclude=.env* --exclude=*.env --exclude-dir=.keys`, rg `-g '
                            '\'!.env*\' -g \'!*.env\' -g \'!.keys\'`, or search a smaller folder; listing matching file '
                            'names (`-l`) is allowed. ' + LOADER_USAGE)
SECRET_DUMP_MESSAGE = ('Blocked: this loads secrets into a shell and then {what}, which prints '
                       'their values into the tool output. Pass the variables to the program '
                       'that needs them and do not print them; check that a variable is set '
                       'with `test -n "${{NAME:+x}}"`. ' + LOADER_USAGE)
SECRET_EMIT_MESSAGE = ('Blocked: --emit is load-env.sh\'s internal channel and writes the '
                       'values to stdout. ' + LOADER_USAGE)
SECRET_SOURCE_MESSAGE = ('Blocked: {count} line(s) of {path} are not plain NAME=value (an unquoted '
                         'space, &, ;, |, $ or similar), so `source` would run parts of the values as '
                         'commands and print them in the error text (2026-11-07 two passwords '
                         'leaked this way). The loader reads the file without running it. '
                         + LOADER_USAGE)
DOCKER_ENV_MESSAGE = ('Blocked: this {what}, and container environments hold passwords and connection '
                      'strings (2026-12-05 a Redis password reached the transcript this way). Ask for '
                      'the fields you need: `docker inspect --format \'{{{{.State.Status}}}} '
                      '{{{{.Config.Image}}}}\' NAME`; variable names without values: `docker inspect '
                      '--format \'{{{{range .Config.Env}}}}{{{{println (index (split . "=") 0)}}}}'
                      '{{{{end}}}}\' NAME`; one value that is not a secret: `docker exec NAME printenv '
                      'VARNAME`.')
# A line `source` can take without running anything: blank, a comment, or NAME= with a quoted
# value or one free of shell operators. `* ? ~ ! #` inside a value are plain text in an assignment.
SOURCE_SAFE = re.compile(r'''\s*(?:(?:export\s+)?[A-Za-z_]\w*=(?:'[^']*'|"[^"`$\\]*"|[^\s&;|<>()`$'"\\]*))?\s*(?:#.*)?''')
DOCKER_GLOBAL_VALUES = {'-f', '--file', '--context', '-c', '-p', '--project-name', '-H', '--host', '--project-directory'}
DOCKER_VALUE_FLAGS = {'-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys',
                      '--index'}


def unsafe_source_lines(word, folder):
    """How many lines of a secret file the shell would run as commands when sourced."""
    try:
        with open(os.path.join(folder, os.path.expanduser(word)), errors='replace') as stream:
            lines = stream.read(1_000_000).splitlines()
    except OSError:
        return 0
    return sum(not SOURCE_SAFE.fullmatch(line) for line in lines)


# The one `.Config.Env` template that prints names only, as DOCKER_ENV_MESSAGE hands it out.
DOCKER_ENV_NAMES = '{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}'


def docker_env_dump(args):
    """What a docker command prints of a container's environment, else None."""
    verb = next((i for i, word in enumerate(args) if word in ('inspect', 'exec')), None)
    before = iter(args[:verb or 0])
    for word in before:
        if word in DOCKER_GLOBAL_VALUES:
            next(before, None)  # `--context lab`, `compose -f a.yml`
        elif not word.startswith('-') and word not in ('container', 'compose'):
            return None  # `docker image inspect`, `docker network inspect`: no container environment
    if verb is None:
        return None
    rest = args[verb + 1:]
    if args[verb] == 'inspect':
        template = next((w.split('=', 1)[1] if '=' in w else (rest[i + 1] if i + 1 < len(rest) else '')
                         for i, w in enumerate(rest)
                         if w in ('-f', '--format') or w.startswith('--format=')), None)
        if template is None or re.search(r'Env|^\s*json\s*$|\.Config\s*}}|{{\s*(?:json\s+)?\.\s*}}',
                                         template.replace(DOCKER_ENV_NAMES, '')):
            return 'prints the whole container record, environment included (`docker inspect`)'
        return None
    words = iter(rest)
    command = []
    for word in words:
        if word in DOCKER_VALUE_FLAGS:
            next(words, None)
        elif not word.startswith('-'):
            command = list(words)  # word is the container or service
    name = os.path.basename(command[0]) if command else ''
    plain = [w for w in command[1:] if not w.startswith('-') and not ASSIGNMENT.match(w)]
    if name in ('env', 'printenv') and not plain:
        return f'runs `{name}` inside the container'
INDIRECT_NOTE = ('and also runs a reader on a file name it only gets while it runs (xargs, '
                 '$(...), backticks, eval, or a loop or other variable set in the command), '
                 'so the reader may print that file. If the reader is meant for another file, '
                 'write that file\'s name out instead. ')
SECRET_INDIRECT_MESSAGE = 'Blocked: this names {path} ' + INDIRECT_NOTE + LOADER_USAGE
GREP_FILTER = ('Add a `glob` that leaves secret files out (`*.py`, `*.{{ts,md}}`, or `!.env* '
               '!*.env !.keys`) or a `type` (`py`), Grep a narrower path, or use output_mode '
               '`files_with_matches`. ')
SECRET_GREP_MESSAGE = ('Blocked: Grep in content mode on {root} would print lines of the secret '
                       'file {path}. ' + GREP_FILTER + LOADER_USAGE)
SECRET_GREP_UNCHECKED_MESSAGE = ('Blocked: Grep in content mode on {root}, and host-guard could '
                                 'not check (`rg --files` missing or over 5 s) that no secret '
                                 'file (.env, .env.*, *.env, .keys/) is inside. ' + GREP_FILTER
                                 + LOADER_USAGE)

# Client and service config files that hold keys (ouob-tw/LoopAgentTeams-work#866). A path
# ending in / is a folder: everything below it counts. config.json `secret_paths` adds more.
DEFAULT_SECRET_PATHS = ('~/.codex/auth.json',
                        '~/.claude/.credentials.json', '~/.claude.json', '~/.claude/backups/',
                        '~/cliproxyapi/config.yaml', '~/cliproxyapi/auths/',
                        '~/cliproxyapi/secrets.txt')
# Files that hold no key and are read and edited freely, but whose backups may still hold one
# from an older version (ouob-tw/LoopAgentTeams-work#1074).
BACKUP_SECRET_PATHS = ('~/.codex/config.toml',)
# Client folders the user can move: (variable, default, key files in it).
CLIENT_HOMES = (('CODEX_HOME', '~/.codex', ('auth.json',), ('config.toml',)),
                ('CLAUDE_CONFIG_DIR', '~/.claude', ('.credentials.json',), ()))
CLIENT_HOME_DEFAULTS = {variable: default for variable, default, *_ in CLIENT_HOMES}
CLIENT_HOME_REF = re.compile(r'\$(?:\{(CODEX_HOME|CLAUDE_CONFIG_DIR)\}|(CODEX_HOME|CLAUDE_CONFIG_DIR)\b)')
# shown: as configured; path: absolute; tail: the parts below the home folder (None outside
# it), which code text is matched against; folder: everything below path counts; anywhere:
# the tail also matches below any other folder (built-in entries only); backups: the backups
# of the file count, not the file itself.
Listed = collections.namedtuple('Listed', 'shown path tail folder anywhere backups')
LISTED_FOLDER_FILES = 200
CONFIG_USAGE = ('To check a setting or change one in place, save a short Python script as a '
                'file that opens the config, reads or edits only the key you need and prints '
                'only key names or set/missing, never values; write the config path inside the '
                'script, not on its command line, and run it with `uv run --no-project python '
                'SCRIPT`. The path in `python -c` or a heredoc fed to Python is blocked. A '
                'backup next to it (`cp F F.bak`) and listing names (`ls`, `test -f`, `stat`, '
                '`grep -l`) are allowed.')
CONFIG_READ_MESSAGE = ('Blocked: this reads {path}, a client or service config file that holds '
                       'keys. Its values would land in the tool output and go to the model '
                       'provider (2026-12-09 a proxy key leaked this way from a Codex config). '
                       + CONFIG_USAGE)
CONFIG_SEARCH_MESSAGE = ('Blocked: this searches {root} recursively and would print lines of '
                         '{path}, a client or service config file that holds keys. Search a '
                         'narrower folder or leave it out (grep `--exclude=NAME`, '
                         '`--exclude-dir=DIR`; rg `-g \'!NAME\'`); listing matching file names '
                         '(`-l`) is allowed. ' + CONFIG_USAGE)
CONFIG_INDIRECT_MESSAGE = ('Blocked: this names {path}, a client or service config file that '
                           'holds keys, ' + INDIRECT_NOTE + CONFIG_USAGE)
_listed = None


class ConfigPath(str):
    """A secret path found through the config list, so the message names the config route."""


def build_listed(extra):
    home = os.path.expanduser('~')
    built_in, backups = list(DEFAULT_SECRET_PATHS), list(BACKUP_SECRET_PATHS)
    for variable, _, names, backup_only in CLIENT_HOMES:
        value = os.environ.get(variable, '')
        if value.startswith('/'):
            built_in += [os.path.join(value, name) for name in names]
            backups += [os.path.join(value, name) for name in backup_only]
    entries = []
    # a path the user adds counts only where it is, so a fixture with the same name passes
    for shown, anywhere, only in [*((s, True, False) for s in built_in),
                                  *((s, True, True) for s in backups),
                                  *((s, False, False) for s in extra
                                    if s.startswith(('/', '~/')))]:
        path = os.path.normpath(os.path.expanduser(shown))
        tail = None
        if home not in ('', '/') and path != home and within(path, home):
            tail = Path(os.path.relpath(path, home)).parts
        entries.append(Listed(shown, path, tail, shown.endswith('/'), anywhere, only))
    return entries


def set_listed(extra):
    global _listed
    _listed = build_listed(extra)


def listed():
    return _listed if _listed is not None else build_listed(())


def backup_name(name, base):
    """True for a backup of base (config.toml.bak, .claude.json.backup.1), not a template."""
    return name.startswith(base + '.') and not any(
        part in SECRET_TEMPLATES for part in name[len(base) + 1:].lower().split('.'))


def listed_match(full):
    """The listed entry an absolute normalized path falls under, else None. An entry below the
    home folder also matches the same relative path below any folder (a copy in a temp HOME,
    /root), and a file entry also its backups."""
    parts = Path(full).parts[1:]
    name = parts[-1] if parts else ''
    for entry in listed():
        tail = entry.tail if entry.anywhere else None
        if entry.folder:
            if within(full, entry.path) or tail and any(
                    parts[i:i + len(tail)] == tail for i in range(len(parts) - len(tail) + 1)):
                return entry
        elif not entry.backups and within(full, entry.path) or (
                os.path.dirname(full) == os.path.dirname(entry.path)
                and backup_name(name, os.path.basename(entry.path))):
            return entry
        elif tail and len(parts) >= len(tail) and parts[len(parts) - len(tail):-1] == \
                tail[:-1] and (name == tail[-1] and not entry.backups or backup_name(name, tail[-1])):
            return entry
    return None


def listed_path(full, word, exact):
    """The listed entry for a resolved path. A shell word with spaces counts only when the
    file is there, so a message such as "do not read ~/.claude.json" is not one."""
    if not exact and any(c.isspace() for c in word) and not os.path.lexists(full):
        return None
    found = listed_match(full)
    if not found and os.path.lexists(full):
        found = listed_match(os.path.realpath(full))
    return found


def expand_known(word):
    """word with $HOME, other set variables and the client folders (set or not) expanded as
    the hook sees them; variables it cannot resolve stay as written."""
    def client_home(match):
        variable = match.group(1) or match.group(2)
        return os.environ.get(variable) or CLIENT_HOME_DEFAULTS[variable]
    word = CLIENT_HOME_REF.sub(client_home, word)
    return os.path.expanduser(os.path.expandvars(word))


def search_root(word, folder):
    """The absolute folder a search starts at, or None when a variable is left unresolved."""
    word = expand_known(word)
    if '$' in word or '`' in word:
        return None
    return os.path.normpath(os.path.join(str(folder), word))


def listed_variable_word(word, folder):
    """The listed entry a word with $VAR names: $HOME and the client folders expand as the
    hook sees them; for other variables the parts after the last one must match a tail."""
    word = expand_known(word)
    if '$' not in word and '`' not in word:
        return listed_match(os.path.normpath(os.path.join(str(folder), word)))
    parts = word.split('/')
    last = max(i for i, part in enumerate(parts) if '$' in part or '`' in part)
    kept = [part for part in parts[last + 1:] if part]
    return listed_match(os.path.normpath('/$/' + '/'.join(kept))) if kept else None


def listed_in_text(text, folder=None):
    """The listed entry a piece of code run in folder names, else None. folder None (only
    naming the kind of a block message) takes a relative path as one from the home folder."""
    for entry in listed():
        def counts(end):  # for a backups entry, only a mention that goes on as a backup
            if entry.backups and re.match(r'\*|\[|\{|\?[*?]|\.[*?\[{]', text[end:]):
                return True  # or as a glob that reaches one (name*, name.*)
            suffix = re.match(r'\.([\w.-]*\w)', text[end:])
            return not entry.backups or bool(suffix) and backup_name('f.' + suffix.group(1), 'f')
        if any(counts(m.end()) for spelled in (entry.path, entry.shown.rstrip('/'))
               for m in re.finditer(re.escape(spelled), text)):
            return entry.shown
        if entry.tail and any(counts(m.end()) and (
                entry.anywhere or from_home(text[:m.start()], folder))
                for m in listed_text_pattern(entry.tail).finditer(text)):
            return entry.shown
    return None


def from_home(before, folder):
    """True when the code before a path tail starts it at the home folder: ~/, $HOME/, or a
    join onto something that is not a folder name (Path.home() / , os.environ['HOME'], ). A
    string that starts with the tail ('svc/tokens.ini') is relative to the working folder;
    fixtures/svc/... and os.path.join('fixtures', 'svc', ...) start below another folder."""
    gap = re.search(r'''[\s'"/,+]*$''', before)
    rest = before[:gap.start()]
    if rest.endswith(('~', 'HOME', 'HOME}')):
        return True
    if any(c in gap.group(0) for c in '/,+'):
        return not rest or not re.match(r'[\w.-]', rest[-1])
    return folder is None or os.path.normpath(str(folder)) == os.path.expanduser('~')


@functools.lru_cache(maxsize=None)
def listed_text_pattern(tail):
    """The parts of a tail written next to each other in code: joined by /, or as separate
    strings joined by `, ` or ` / ` (os.path.join, pathlib) - not scattered through the text."""
    return re.compile(r'''[\s'"/,+]*'''.join(re.escape(part) for part in tail) + r'(?![\w-])')


def name_filter(patterns):
    """keep(parts) for a search limited to file names matching any of patterns (the last
    component of each); no patterns keeps everything."""
    names = [p.rsplit('/', 1)[-1] for p in patterns]
    return lambda parts: not names or any(fnmatch.fnmatch(parts[-1], n) for n in names)


def listed_reached(root, keep):
    """The first file of a listed entry inside root that a search keeping the file's parts
    relative to root (keep(parts)) would read, else None."""
    for entry in listed():
        if entry.path == root or not within(entry.path, root) or not os.path.lexists(
                entry.path):
            continue
        files = [entry.path]
        if entry.backups:
            parent, base = os.path.split(entry.path)
            try:
                files = [os.path.join(parent, n) for n in sorted(os.listdir(parent))
                         if backup_name(n, base)]
            except OSError:
                files = []
        elif os.path.isdir(entry.path):
            files = []
            for base, _, names in os.walk(entry.path):
                files += [os.path.join(base, n) for n in names]
                if len(files) >= LISTED_FOLDER_FILES:
                    break
        for path in files:
            if keep(Path(os.path.relpath(path, root)).parts):
                return ConfigPath(path)
    return None


def secret_name(name):
    """True for a file name that holds secrets: .env, .env.*, *.env, but not a template such
    as .env.example."""
    lower = name.lower()
    if not (lower.startswith('.env.') or lower.endswith('.env')):
        return False
    return not any(part in SECRET_TEMPLATES for part in lower.split('.'))


def braces(word):
    """The words a single level of {a,b} expands to."""
    match = re.search(r'\{([^{}]*,[^{}]*)\}', word)
    if not match:
        return [word]
    return [word[:match.start()] + part + word[match.end():]
            for part in match.group(1).split(',')]


def secret_file(text, folder, exact=False):
    """The text when it names a secret file (or the .keys folder), else None. Globs match as
    the shell would: a leading-dot pattern may match .env, a bare * does not. A shell word
    with spaces counts only as a path with a folder (`"/my proj/.env"`, `".keys/a b"`), so a
    message such as "load .env" is not one; exact (a tool's file path) takes the text as the path."""
    for word in [text] if exact else braces(text):
        if not word:
            continue
        if not exact and any(c.isspace() for c in word) and '/' not in word:
            # prose such as "load .env", unless it names a file that is there or the shell
            # already stands inside .keys
            if '$' in word or '`' in word:
                continue
            if (SECRET_DIR in Path(str(folder)).parts or secret_name(word)) and os.path.lexists(
                    os.path.join(str(folder), word)):
                return text
            continue
        if '$' in word or '`' in word:  # "$DIR/.env": the parts the shell keeps as written
            last = word.rsplit('/', 1)[-1]
            if (('$' not in last and '`' not in last and secret_name(last))
                    or f'/{SECRET_DIR}/' in word or word.startswith(f'{SECRET_DIR}/')):
                return text
            if listed_variable_word(word, folder):
                return ConfigPath(text)
            continue
        path = os.path.expanduser(word)
        full = os.path.normpath(os.path.join(str(folder), path))
        if PROC_ENVIRON.search(full):
            return text
        if SECRET_DIR in Path(full).parts:
            return text
        if listed_path(full, word, exact):
            return ConfigPath(text)
        name = os.path.basename(full)
        if any(c in word for c in GLOB_CHARS):
            if name.startswith('.') and any(fnmatch.fnmatch(sample, name) for sample in
                                            ('.env', '.env.local', SECRET_DIR)):
                return text
            try:
                matches = glob.glob(full)[:200]
            except (OSError, ValueError, re.error):
                matches = []
            if any(secret_name(os.path.basename(m)) or SECRET_DIR in Path(m).parts
                   for m in matches):
                return text
            if any(listed_match(os.path.normpath(m)) for m in matches):
                return ConfigPath(text)
        elif secret_name(name):
            return text
    return None


def secret_operand(word, folder):
    """The secret file a command word names: the word itself, the value of --opt=VALUE,
    curl's @FILE, or the path of git's REV:PATH and scp's HOST:PATH."""
    candidates = [] if word.startswith('-') else [word]
    if '=' in word:
        candidates.append(word.split('=', 1)[1])
    if word.startswith('@'):
        candidates.append(word[1:])
    for candidate in candidates:
        found = secret_file(candidate, folder)
        if found:
            return found
    if ':' in word and not word.startswith('-'):
        rev, path = word.rsplit(':', 1)
        # git REV:PATH names a blob, which need not exist here; "fix: load .env" is prose
        exact = not any(c.isspace() for c in rev) and not path[:1].isspace()
        found = secret_file(path, folder, exact=exact)
        if found:
            return found
    return None


def secret_in_text(text, folder):
    """A secret file named inside code (python -c, awk programs, heredoc bodies), or a dotenv
    loader, else None."""
    for piece in [text, *joined_literals(text)]:
        for token in SECRET_IN_TEXT.findall(piece):
            found = secret_file(token, folder)
            if found:
                return found
        found = listed_in_text(piece, folder)
        if found:
            return ConfigPath(found)
    code = any(c.isspace() for c in text) or '(' in text
    match = DOTENV_IN_TEXT.search(text) if code else None
    return f'a dotenv loader ({match.group(0).rstrip("( ")})' if match else None


def joined_literals(text):
    """The strings that runs of two or more string literals joined by + or written next to
    each other ('.' + 'env', '.e' 'nv') make in code."""
    for match in STRING_RUN.finditer(text):
        yield ''.join(a or b for a, b in STRING_LITERAL.findall(match.group(0)))


def variables_of(statements):
    """NAME -> value of the plain assignments in shell text (F=.env, export F=.env)."""
    found = {}
    for words, _ in statements:
        for word in words:
            match = re.match(r'([A-Za-z_]\w*)=(.*)', word, re.S)
            if match and '$' not in match.group(2):
                found[match.group(1)] = match.group(2)
    return found


def expand(word, variables):
    return re.sub(r'\$\{?([A-Za-z_]\w*)\}?',
                  lambda m: variables.get(m.group(1), m.group(0)), word)


def input_redirections(words):
    """(words without redirections, the files read through < redirections)."""
    kept, inputs, i = [], [], 0
    while i < len(words):
        word = words[i]
        match = REDIRECTION.fullmatch(word)
        if match and not word.startswith('<<<') and not re.fullmatch(r'\d*>&\d*-?', word):
            target = match.group('target')
            if target and isinstance(word, Word):  # <"$F": keep what the shell expands
                target = Word(target)
                target.live = word.live
            if not target and i + 1 < len(words):
                i += 1
                target = words[i]
            if '<' in word and '>' not in word.split('<')[0]:
                inputs.append(target)
        else:
            kept.append(word)
        i += 1
    return kept, inputs


def search_options(tool, args):
    """(file operands, pattern given by option, list only, recursive, hidden, includes,
    excludes, exclude_dirs) of a grep-like command's arguments."""
    family = 'rg' if tool == 'rg' else 'ag' if tool == 'ag' else 'ack' if tool.startswith(
        'ack') else 'grep'
    value_short = SEARCH_VALUE_SHORT[family]
    positional, pattern_option, list_only = [], False, False
    recursive, hidden_count = family != 'grep', 0
    hidden = no_ignore = False
    includes, excludes, exclude_dirs, files = [], [], [], []
    rules = []  # grep's --include/--exclude in command-line order: the last match wins
    selection = []  # rg options that decide which files it reads, for `rg --files`
    i = 0

    def take(option, value):
        nonlocal pattern_option, recursive
        if family == 'rg' and option in RG_SELECTION_VALUES:
            selection.extend([option, value])
        if option in ('-e', '--regexp'):
            pattern_option = True
        elif option in ('-f', '--file'):
            pattern_option = True
            files.append(value)
        elif option in ('-d', '--directories') and family == 'grep' and value == 'recurse':
            recursive = True
        elif option == '--include':
            includes.append(value)
            rules.append(('include', value))
        elif option == '--exclude':
            excludes.append(value)
            rules.append(('exclude', value))
        elif option == '--exclude-dir':
            exclude_dirs.append(value.rstrip('/') or value)  # grep ignores a trailing /
        elif option in ('-g', '--glob', '--iglob') and family == 'rg':
            (excludes if value.startswith('!') else includes).append(value.lstrip('!'))
            if value.startswith('!'):
                exclude_dirs.append(value.lstrip('!'))

    while i < len(args):
        word = args[i]
        i += 1
        if word == '--':
            positional.extend(args[i:])
            break
        if word.startswith('--'):
            option, has_value, value = word.partition('=')
            if option in SEARCH_LIST_LONG:
                list_only = True
            elif option in ('--recursive', '--dereference-recursive'):
                recursive = True
            elif option == '--hidden':
                hidden = True
            elif option.startswith('--no-ignore'):
                no_ignore = True
            if family == 'rg' and option in RG_SELECTION_FLAGS | {'--hidden'} or \
                    option.startswith('--no-ignore'):
                selection.append(option)
            if option in SEARCH_VALUE_LONG:
                if not has_value and i < len(args):
                    value = args[i]
                    i += 1
                take(option, value)
            continue
        if word.startswith('-') and len(word) > 1:
            for j, char in enumerate(word[1:], 1):
                if char in value_short:
                    value = word[j + 1:]
                    if not value and i < len(args):
                        value = args[i]
                        i += 1
                    take('-' + char, value)
                    break
                if char in SEARCH_LIST_SHORT[family]:
                    list_only = True
                elif char in 'rR' and family == 'grep':
                    recursive = True
                elif char == '.' and family == 'rg':
                    hidden = True
                elif char == 'u' and family == 'rg':
                    hidden_count += 1
                if family == 'rg' and char in '.uL':
                    selection.append('-' + char)
            continue
        positional.append(word)
    no_ignore = no_ignore or hidden_count >= 1
    hidden = hidden or hidden_count >= 2
    if tool == 'rg' and '--files' in args:
        operands = positional
    else:
        operands = positional if pattern_option else positional[1:]
    return (operands + files, list_only, recursive, hidden, includes, rules, exclude_dirs,
            selection)


def rg_secret(selection, root, folder):
    """The first secret file rg would read under root with the user's selection options
    (hidden files, ignore files, globs, types), asked from `rg --files` itself; UNCHECKED
    when rg is missing or too slow. Only paths are read, never file content."""
    rg = shutil.which('rg')
    if not rg or not os.path.exists(root):
        return None if rg else UNCHECKED
    try:
        process = subprocess.Popen([rg, '--files', '--null', *selection, '--', root],
                                   cwd=str(folder), stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
    except OSError:
        return UNCHECKED
    timer = threading.Timer(RG_TIMEOUT, process.kill)
    timer.start()
    try:
        buffer = b''
        for chunk in iter(lambda: process.stdout.read(65536), b''):
            *paths, buffer = (buffer + chunk).split(b'\0')
            for raw in paths:
                path = os.fsdecode(raw)
                if secret_name(os.path.basename(path)) or SECRET_DIR in Path(path).parts:
                    process.kill()
                    return path
                if listed_match(os.path.normpath(os.path.join(str(folder), path))):
                    process.kill()
                    return ConfigPath(path)
        process.wait()
        return UNCHECKED if process.returncode < 0 else None
    finally:
        timer.cancel()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def grep_searched(name, rules):
    """GNU grep: the last matching --include/--exclude decides; with no match, a file is
    searched unless the first rule is an --include."""
    for kind, pattern in reversed(rules):
        if fnmatch.fnmatch(name, pattern):
            return kind == 'include'
    return not rules or rules[0][0] != 'include'


def rg_type_filter(selection):
    """name -> whether rg's -t/--type and -T/--type-not options keep a file of that name,
    with the globs from `rg --type-list`; keeps everything when rg cannot say."""
    wanted = [v for o, v in zip(selection, selection[1:]) if o in ('-t', '--type')]
    unwanted = [v for o, v in zip(selection, selection[1:]) if o in ('-T', '--type-not')]
    rg = shutil.which('rg')
    if not (wanted or unwanted) or not rg:
        return lambda name: True
    try:
        listing = subprocess.run([rg, '--type-list'], capture_output=True, text=True,
                                 timeout=RG_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return lambda name: True
    globs = {}
    for line in listing.splitlines():
        kind, _, patterns = line.partition(':')
        globs[kind.strip()] = [g.strip() for g in patterns.split(',') if g.strip()]

    def matches(name, kinds):
        return any(fnmatch.fnmatch(name, g) for k in kinds for g in globs.get(k, []))
    if any(k not in globs for k in wanted + unwanted):
        return lambda name: True  # --type-add or a typo: rg decides, keep the block
    return lambda name: (not wanted or matches(name, wanted)) and not matches(name, unwanted)


def secret_below(root, rules, exclude_dirs):
    """The first secret file a recursive search of root would read, UNCHECKED when the walk
    ran out of budget and the options do not leave secret files out, else None. Looks at up
    to WALK_BUDGET entries breadth first, skipping .git, node_modules and virtual
    environments."""
    def left_out(name, patterns):  # grep matches each pattern as written against base names
        return any(fnmatch.fnmatch(name, p) for p in patterns)

    includes = [p for kind, p in rules if kind == 'include']

    if os.path.isfile(root):
        return None
    budget, queue = WALK_BUDGET, collections.deque([root])
    while queue and budget > 0:  # breadth first: secrets sit near the top of a project
        folder = queue.popleft()
        try:
            entries = list(os.scandir(folder))
        except OSError:
            continue
        budget -= len(entries)
        keys = SECRET_DIR in Path(folder).parts
        for entry in entries:
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if entry.name in WALK_SKIP or left_out(entry.name, exclude_dirs):
                    continue
                if entry.name == SECRET_DIR and not includes:
                    return entry.path
                queue.append(entry.path)
            elif (keys or secret_name(entry.name)) and grep_searched(entry.name, rules):
                return entry.path
            elif listed_match(os.path.normpath(entry.path)) and grep_searched(entry.name, rules):
                return ConfigPath(entry.path)
    if not queue:
        return None
    # Only an exclusion after the last --include proves it: a name filter (--include='*.txt')
    # can select .env.txt again.
    last = max((i for i, (kind, _) in enumerate(rules) if kind == 'include'), default=-1)
    patterns = {p for i, (kind, p) in enumerate(rules) if kind == 'exclude' and i > last}
    files_out = (bool(patterns & {'*', '.*', '.env*'}) or {'.env', '.env.*'} <= patterns) \
        and bool(patterns & {'*', '*.env'})  # whole families, not sample names
    keys_out = any(fnmatch.fnmatch(SECRET_DIR, p) for p in exclude_dirs)
    return None if files_out and keys_out else UNCHECKED


def search_problem(tool, args, folder):
    """The block message for a grep-like command that prints a secret file's lines."""
    operands, list_only, recursive, hidden, includes, rules, exclude_dirs, selection = \
        search_options(tool, args)
    if list_only:
        return None
    for word in operands:
        found = secret_operand(word, folder)
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    if not recursive or tool not in ('grep', 'egrep', 'fgrep', 'rg'):
        return None
    rg = tool == 'rg'
    for word in operands or ['.']:
        root = search_root(word, folder)
        if root is None:
            continue
        types = rg_type_filter(selection) if rg else None
        found = listed_reached(root, (lambda parts: (
            hidden or not any(p.startswith('.') for p in parts))
            and not any(fnmatch.fnmatch(p, g) for p in parts for g in exclude_dirs)
            and name_filter(includes)(parts)
            and types(parts[-1]))
            if rg else (lambda parts: grep_searched(parts[-1], rules) and not any(
                fnmatch.fnmatch(p, g) for p in parts[:-1] for g in exclude_dirs)))
        if found:
            return SECRET_SEARCH_MESSAGE, {'root': word, 'path': found}
        found = rg_secret(selection, root, folder) if rg else secret_below(root, rules,
                                                                            exclude_dirs)
        if found == UNCHECKED:
            if rg and not hidden and not includes:  # plain rg sees only visible *.env files
                continue
            return SECRET_UNCHECKED_MESSAGE, {'root': word}
        if found:
            return SECRET_SEARCH_MESSAGE, {'root': word, 'path': found}
    return None


def find_problem_secret(args, folder):
    """find that runs a reader on a secret file through -exec."""
    runs = [args[i + 1] for i, w in enumerate(args[:-1]) if w in FIND_EXEC]
    if not any(os.path.basename(r) not in SECRET_NAME_ONLY for r in runs):
        return None
    names = [args[i + 1] for i, w in enumerate(args[:-1]) if w in FIND_NAMES]
    starts = []
    for word in args:
        if word.startswith(('-', '(', '!')):
            break
        starts.append(word)
    for word in starts:
        found = secret_file(word, folder)
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    for pattern in names:
        if secret_pattern(pattern.rsplit('/', 1)[-1]):
            return SECRET_READ_MESSAGE, {'path': pattern}
    for word in starts or ['.']:
        root = search_root(word, folder)
        if root is None:
            continue
        found = listed_reached(root, name_filter(names))
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    if names:
        return None
    for word in starts or ['.']:
        root = search_root(word, folder)
        if root is None:
            continue
        found = secret_below(root, [], [])
        if found == UNCHECKED:
            return SECRET_UNCHECKED_MESSAGE, {'root': word}
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    return None


def secret_pattern(pattern):
    """True when a name pattern (find -name, a Grep glob) can match a secret file."""
    return any(fnmatch.fnmatch(sample, pattern) for sample in SECRET_SAMPLES)


def git_problem(args, folder):
    i = 0
    while i < len(args) and args[i].startswith('-'):
        i += 2 if args[i] in GIT_VALUE_OPTIONS else 1
    sub, rest = (args[i], args[i + 1:]) if i < len(args) else ('', [])
    if sub in GIT_NAME_ONLY:
        return None
    blob = any(':' in w and secret_operand(w, folder) for w in rest)  # REV:.env shows it
    if not blob and sub in ('diff', 'log', 'show', 'whatchanged') and any(
            w.split('=')[0] in GIT_NAME_FLAGS for w in rest) and not any(
            w in ('-p', '-u', '--patch') or re.fullmatch(r'-[A-Za-z]*p', w) for w in rest):
        return None
    if sub == 'grep':
        return search_problem('grep', rest, folder)
    return generic_problem(rest, folder)


def copy_problem(args, folder):
    """cp/mv/... is fine while a secret file lands in another secret file."""
    operands = [w for w in args if not w.startswith('-')]
    target = next((args[i + 1] for i, w in enumerate(args[:-1]) if w in ('-t',
                                                                       '--target-directory')),
                  None)
    if target is None and operands:
        target, operands = operands[-1], operands[:-1]
    if target is not None and secret_operand(target, folder):
        return None
    for word in operands:
        found = secret_operand(word, folder)
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    return None


def without_env_files(args):
    """args without --env-file and its value: docker, uv, node and bun load that file into
    the program's environment without printing it."""
    kept, skip = [], False
    for word in args:
        if skip:
            skip = False
        elif word == '--env-file':
            skip = True
        elif not word.startswith('--env-file='):
            kept.append(word)
    return kept


def generic_problem(args, folder):
    for word in without_env_files(args):
        found = secret_operand(word, folder)
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    return None


# Variables bash keeps for itself (readonly or recomputed on every read): a sourced file
# cannot leave its own value in them, so printing them shows nothing from it.
SHELL_VARIABLES = {'PPID', 'UID', 'EUID', 'RANDOM', 'LINENO', 'BASHPID'}
VARIABLE_REF = re.compile(r'\$(?:\{[#!]?)?([A-Za-z_]\w*)')


def loader_names(rest):
    """The names a load-env call loads, or None for all of them (--all)."""
    start = next(i for i, w in enumerate(rest) if os.path.basename(w) in LOADER_NAMES)
    words = rest[start + 1:]
    words = words[:words.index('--')] if '--' in words else words
    names, i = set(), 0
    while i < len(words):
        word = words[i]
        if word == '--all':
            return None
        if word in ('--file', '--raw'):
            if word == '--raw' and i + 1 < len(words):
                names.add(words[i + 1])
            i += 2
            continue
        if not word.startswith('-'):
            names.add(word)
        i += 1
    return names


def dump_kind(words):
    """(what, names) for a statement that prints the shell's variables, else None. names is
    the set of variables an echo or printf references, None when it prints them all."""
    rest = after_prefixes(words)
    if not rest:
        return ('runs `env`', None) if any(os.path.basename(w) == 'env' for w in words) \
            else None
    name, args = os.path.basename(rest[0]), rest[1:]
    if name == 'env':
        command = [w for w in args if not w.startswith('-') and not ASSIGNMENT.match(w)]
        return None if command else ('runs `env`', None)
    if name == 'printenv':
        named = {a for a in args if not a.startswith('-')}
        return 'runs `printenv`', named or None
    if name == 'set' and (not args or any(re.fullmatch(r'-\w*[xv]\w*', a) for a in args)
                          or any(a == '-o' and b in ('xtrace', 'verbose')
                                 for a, b in zip(args, args[1:]))):
        return 'turns on shell tracing or lists the variables (`set`)', None
    if name in ('export', 'declare', 'typeset') and (
            not [a for a in args if not a.startswith('-')] or any('p' in a for a in args
                                                                  if a.startswith('-'))):
        return f'lists the variables (`{name}`)', None
    referenced = {m.group(1) for a in args for m in VARIABLE_REF.finditer(a)}
    if name in ('echo', 'printf') and referenced:
        return f'prints a variable (`{name} ${sorted(referenced)[0]}`)', referenced
    if name in SHELLS and any(re.fullmatch(r'-\w*[xv]\w*', a) for a in args
                              if not a.startswith('--')):
        return f'traces the shell (`{name} -x`)', None
    return None


def loader_child(rest):
    """The command after `--` of a load-env.py call (empty when there is none)."""
    return rest[rest.index('--') + 1:] if '--' in rest else []


def statement_secret(words, folder, variables):
    """(kind, detail) for one simple command: ('block', (message, fields)), ('load', child
    words), ('dump', what) or None."""
    words = [expand(w, variables) for w in words]
    kept, inputs = input_redirections(words)
    rest = after_prefixes(kept)
    if any(os.path.basename(w) in LOADER_NAMES for w in rest[:6]):
        if '--emit' in rest:
            return 'block', (SECRET_EMIT_MESSAGE, {'path': '.env'})
        return 'load', (loader_child(rest), loader_names(rest))
    name = os.path.basename(rest[0]) if rest else ''
    names_only = name in SECRET_STDIN_OK or name in SEARCHERS and search_options(
        name, rest[1:])[1]
    for target in inputs:
        found = secret_operand(target, folder)
        if found and not names_only:
            return 'block', (SECRET_READ_MESSAGE, {'path': found})
    dump = dump_kind(kept)
    if dump:
        return 'dump', dump
    if not rest:
        return None
    args = rest[1:]
    if name in ('source', '.'):
        found = secret_operand(args[0], folder) if args else None
        if isinstance(found, ConfigPath):  # not NAME=value: bash runs it and echoes errors
            return 'block', (SECRET_READ_MESSAGE, {'path': found})
        if found and (count := unsafe_source_lines(args[0], folder)):
            return 'block', (SECRET_SOURCE_MESSAGE, {'path': found, 'count': count})
        return ('load', ([], None)) if found else None
    if name == 'docker' and (what := docker_env_dump(args)):
        return 'block', (DOCKER_ENV_MESSAGE, {'what': what})
    if name in SECRET_NAME_ONLY:
        return None
    if CODE_RUNNER.fullmatch(name):
        for word in without_env_files(args):
            found = secret_in_text(word, folder)
            if found:
                return 'block', (SECRET_READ_MESSAGE, {'path': found})
    if name in SEARCHERS:
        problem = search_problem(name, args, folder)
    elif name in ('find', 'bfs'):
        problem = find_problem_secret(args, folder)
    elif name in ('fd', 'fdfind'):
        runs = [args[i + 1] for i, w in enumerate(args[:-1])
                if w in ('-x', '-X', '--exec', '--exec-batch')]
        execs = any(os.path.basename(r) not in SECRET_NAME_ONLY for r in runs)
        problem = generic_problem(args, folder) if execs else None
        if execs and not problem and any('.env' in w or SECRET_DIR in w for w in args):
            problem = SECRET_READ_MESSAGE, {'path': '.env'}
        if execs and not problem:
            problem = fd_listed(args, folder)
    elif name == 'git':
        problem = git_problem(args, folder)
    elif name in SECRET_COPIERS:
        problem = copy_problem(args, folder)
    elif name == 'diff' and any(a in ('-q', '--brief') or re.fullmatch(r'-\w*q\w*', a)
                                for a in args):
        problem = None
    elif name == 'cmp' and not any(a in ('-l', '-b', '--verbose', '--print-bytes')
                                   or re.fullmatch(r'-\w*[lb]\w*', a) for a in args):
        problem = None
    elif name in SHELLS and shell_script(rest) is not None:
        problem = None  # the -c script is read as statements of its own
    else:
        problem = generic_problem(args, folder)
    return ('block', problem) if problem else None


FD_EXEC = {'-x', '-X', '--exec', '--exec-batch'}
FD_VALUES = {'-e', '--extension', '-t', '--type', '-E', '--exclude', '-d', '--max-depth',
             '--min-depth', '--exact-depth', '-S', '--size', '--changed-within',
             '--changed-before', '-o', '--owner', '-C', '--base-directory', '--search-path', '-j',
             '--threads', '--max-results', '--ignore-file', '-c', '--color',
             '--path-separator', '--batch-size', '--format'}


def fd_listed(args, folder):
    """fd -x on a listed config: a word naming one, or a listed file in a searched folder (the
    current folder when none is given) that fd's pattern, -e, -E and hidden rules select."""
    cut = next((i for i, w in enumerate(args) if w in FD_EXEC), len(args))
    pattern, roots, extensions, excludes, hidden, globbing, i = None, [], [], [], False, False, 0
    depth, exact = None, False
    while i < cut:
        word = args[i]
        i += 1
        if listed_in_text(word, folder):
            return SECRET_READ_MESSAGE, {'path': ConfigPath(word)}
        option, has_value, value = word.partition('=')
        if option in FD_VALUES:
            if not has_value:
                value, i = (args[i] if i < cut else ''), i + 1
            if option in ('-e', '--extension'):
                extensions.append(value.lstrip('.'))
            elif option in ('-E', '--exclude'):
                excludes.append(value)
            elif option == '--search-path':
                roots.append(value)
            elif option in ('-C', '--base-directory'):
                folder = search_root(value, folder) or folder
            elif option in ('-d', '--max-depth', '--exact-depth') and value.isdigit():
                depth, exact = int(value), option == '--exact-depth'
        elif word in ('-H', '--hidden', '-u', '--unrestricted') or re.fullmatch(
                r'-[a-zA-Z]*[Hu][a-zA-Z]*', word):
            hidden = True
        elif word in ('-g', '--glob'):
            globbing = True
        elif not word.startswith('-'):
            if pattern is None:
                pattern = word
            else:
                roots.append(word)

    def named(name):
        if not pattern:
            return True
        if globbing:
            return fnmatch.fnmatch(name, pattern)
        try:  # smart case, as fd: an all-lowercase pattern ignores case
            return re.search(pattern, name, 0 if pattern != pattern.lower() else re.I)
        except re.error:
            return True

    def keep(parts):
        return (hidden or not any(p.startswith('.') for p in parts)) and not any(
            fnmatch.fnmatch(p, e) for p in parts for e in excludes) and (
            not extensions or any(parts[-1].endswith('.' + e) for e in extensions)) and named(
            parts[-1]) and (depth is None or (
            len(parts) == depth if exact else len(parts) <= depth))
    for word in roots or ['.']:
        root = search_root(word, folder)
        found = listed_reached(root, keep) if root else None
        if found:
            return SECRET_READ_MESSAGE, {'path': found}
    return None


def heredoc_feeds(command, cwd, loaded, depth):
    """A block for a heredoc that feeds a secret read to an interpreter or a shell."""
    for match in HEREDOC.finditer(command):
        line_start = command.rfind('\n', 0, match.start()) + 1
        opener = command[line_start:match.start()]
        body = match.group(0).split('\n', 1)[1].rsplit('\n', 1)[0]
        try:
            words = shlex.split(opener, comments=True)
        except ValueError:
            words = opener.split()
        segment = []
        for word in words:
            segment = [] if word in ('|', '&&', '||', ';') else segment + [word]
        rest = after_prefixes(segment)
        name = os.path.basename(rest[0]) if rest else ''
        if name in SHELLS or name == 'ssh':
            found = secret_problem(body, cwd, loaded, depth + 1)
            if found:
                return found
        elif CODE_RUNNER.fullmatch(name) or name in ('uv', 'bun'):
            found = secret_in_text(body, cwd)
            if found:
                return SECRET_READ_MESSAGE, {'path': found}
    return None


def leaks(dump, loaded):
    """True when a dump (what, names) prints something of what was loaded. loaded is None
    (nothing loaded), ALL, or the set of loaded names."""
    if loaded is None or dump is None:
        return False
    names = dump[1]
    if names is None:
        return True
    # After `source .env` any name may come from the file, except what the shell sets itself.
    return bool(names - SHELL_VARIABLES) if loaded == ALL else bool(names & loaded)


def merge(loaded, names):
    if names == set():
        return loaded
    if loaded == ALL or names is None:
        return ALL
    return (loaded or set()) | names


POSITIONAL_REF = re.compile(r'\$(?:\{?[0-9@*]\}?)')


def simple_command(words, variables):
    """(words without input redirections, the files those read, the command past its
    prefixes) of one simple command, with the text's plain variables filled in."""
    kept, inputs = input_redirections([expand(w, variables) for w in words])
    return kept, inputs, after_prefixes(kept)


def assigned_names(statements):
    """The variables shell text sets itself: NAME=..., for NAME in, read NAME, mapfile NAME."""
    names = set()
    for words, _ in statements:
        names.update(w.split('=', 1)[0] for w in words if ASSIGNMENT.match(w))
        rest = after_prefixes(words)
        name = os.path.basename(rest[0]) if rest else ''
        if name in ('for', 'select') and len(rest) > 1:
            names.add(rest[1])
        elif name in ('read', 'mapfile', 'readarray'):
            names.update(w for w in rest[1:] if re.fullmatch(r'[A-Za-z_]\w*', w))
    return names


def mentioned_secret(statements, variables):
    """(as written, absolute path) of the first secret file named as an operand anywhere in
    shell text, leaving out what loads it without printing (source, load-env, --env-file)
    and a search's pattern; else None."""
    for words, folder in statements:
        _, inputs, rest = simple_command(words, variables)
        if not rest:
            continue
        name = os.path.basename(rest[0])
        if name in ('source', '.') or any(os.path.basename(w) in LOADER_NAMES for w in rest[:6]):
            continue
        args = without_env_files(rest[1:])
        if name in SEARCHERS:
            args = search_options(name, args)[0]
        for word in args + inputs:
            if not word or word.startswith(('-', '!')):
                continue
            found = secret_operand(word, folder)
            if found:
                written = expand_known(word)
                full = written if '$' in written or '`' in written else os.path.normpath(
                    os.path.join(str(folder), written))
                return found, full
    return None


def indirect_problem(statements, command, variables):
    """A block for shell text that names a secret file in one place and hands a reader a
    file name made while it runs: through xargs, $(...), backticks, eval, or a variable or
    positional parameter set in the same text. The reader is checked as if it got the named
    file, so name-only readers (wc, ls, grep -l) still pass."""
    mention = mentioned_secret(statements, variables)
    if not mention:
        return None
    shown, full = mention
    assigned = assigned_names(statements)
    def made_at_run_time(word):
        # only what the shell expands in this word (Word.live), never quoted text
        live = getattr(word, 'live', frozenset())
        return bool(live & {'$(', '`'} or any(x.startswith('$') for x in live)
                    or live & assigned)
    for words, folder in statements:
        kept, inputs = input_redirections(words)  # the words as tokenized, with Word.live
        rest = after_prefixes(kept)
        if not rest or inner_script(rest) is not None:
            continue  # an eval or sh -c script is read as statements of its own
        piped = any(os.path.basename(w) == 'xargs' for w in kept[:len(kept) - len(rest)])
        given = [rest[0]] + [full if made_at_run_time(w) else w for w in rest[1:]]
        if piped or getattr(words[-1], 'fed', False):
            given.append(full)
        if any(made_at_run_time(w) for w in inputs):
            given += ['<', full]
        if given == rest:
            continue
        found = statement_secret(given, folder, variables)
        if found and found[0] == 'block':
            return SECRET_INDIRECT_MESSAGE, {'path': shown}
    return None


def secret_problem(command, cwd, loaded=None, depth=0):
    """(message, fields) when shell text prints a secret file's content, else None. loaded
    carries what an outer load-env call already put into this shell (see leaks)."""
    if depth > 4 or not command:
        return None
    statements = list(vm_statements(command, cwd))
    variables = variables_of(statements)
    dumps = []
    for words, folder in statements:
        found = statement_secret(words, folder, variables)
        if not found:
            continue
        kind, detail = found
        if kind == 'block':
            return detail
        if kind == 'dump':
            dumps.append(detail)
            continue
        child_words, names = detail
        if not child_words:  # sourced: the variables stay in this shell
            loaded = merge(loaded, names)
        else:  # load-env.py ... -- COMMAND: COMMAND alone gets the variables
            child = after_prefixes(child_words)
            script = shell_script(child) if child and os.path.basename(child[0]) in SHELLS \
                else None
            inner = secret_problem(script, folder, merge(None, names), depth + 1) \
                if script else None
            if inner:
                return inner
            dump = dump_kind(child_words)
            if leaks(dump, merge(None, names)):
                return SECRET_DUMP_MESSAGE, {'what': dump[0]}
    for dump in dumps:
        if leaks(dump, loaded):
            return SECRET_DUMP_MESSAGE, {'what': dump[0]}
    return heredoc_feeds(command, cwd, loaded, depth) or indirect_problem(
        statements, command, variables)


def secret_message(found):
    message, fields = found
    path = fields.get('path')
    if isinstance(path, ConfigPath) or isinstance(path, str) and listed_in_text(path):
        message = {SECRET_READ_MESSAGE: CONFIG_READ_MESSAGE,
                   SECRET_SEARCH_MESSAGE: CONFIG_SEARCH_MESSAGE,
                   SECRET_GREP_MESSAGE: CONFIG_SEARCH_MESSAGE,
                   SECRET_INDIRECT_MESSAGE: CONFIG_INDIRECT_MESSAGE}.get(message, message)
    return message.format(loader=LOADER_COMMAND, loader_sh=shlex.quote(str(LOADER_SH)),
                          **{'path': '.env', **fields})


def secret_tool_problem(tool, tool_input, cwd):
    """The block message for a Claude file tool that shows a secret file's content."""
    if tool in ('Read', 'Edit', 'NotebookEdit'):
        path = tool_input.get('notebook_path' if tool == 'NotebookEdit' else 'file_path')
        found = secret_file(path, cwd, exact=True) if isinstance(path, str) and path else None
        return secret_message((SECRET_READ_MESSAGE, {'path': found})) if found else None
    if tool == 'Grep' and tool_input.get('output_mode') == 'content':
        path, pattern = tool_input.get('path'), tool_input.get('glob')
        path = path if isinstance(path, str) and path else ''
        globs = grep_tool_globs(pattern) if isinstance(pattern, str) else []
        kind = tool_input.get('type') if isinstance(tool_input.get('type'), str) else ''
        found = secret_file(path, cwd, exact=True) if path else None
        # a glob written for secret files (.env*, **/*.env), not one that matches everything;
        # with a ! exclusion as well, the folder check below decides
        if not any(g.startswith('!') for g in globs):
            found = found or next((g for g in globs if any(
                secret_pattern(part.rsplit('/', 1)[-1]) and not fnmatch.fnmatch(
                    ORDINARY_FILE, part.rsplit('/', 1)[-1]) for part in braces(g))), None)
        if found:
            return secret_message((SECRET_READ_MESSAGE, {'path': found}))
        return grep_tool_folder(path, cwd, globs, kind)
    return None


# Folders Claude's Grep leaves out (`--glob !NAME`); it also runs rg with --hidden --no-follow
# and keeps rg's .gitignore handling.
GREP_TOOL_SKIP = ('.git', '.svn', '.hg', '.bzr', '.jj', '.sl')
# SECRET_SAMPLES as path parts; a file inside .keys stands for the folder
SECRET_SAMPLE_PATHS = tuple((s, 'x') if s == SECRET_DIR else (s,) for s in SECRET_SAMPLES)
# a name any glob meant to match everything also matches
ORDINARY_FILE = 'README.md'


def grep_tool_globs(pattern):
    """The globs Claude's Grep passes to rg for its glob field: split on spaces, then on
    commas outside {...}."""
    globs = []
    for piece in pattern.split():
        globs += [piece] if '{' in piece and '}' in piece else [p for p in piece.split(',') if p]
    return globs


def grep_tool_keep(globs, kind):
    """keep(parts) approximating which files Grep's globs and type leave in."""
    def last(glob):
        parts = [p for p in glob.strip('/').split('/') if p and p != '**']
        return parts[-1] if parts else '*'
    includes = [last(g) for g in globs if not g.startswith('!')]
    excludes = [last(g[1:]) for g in globs if g.startswith('!') and len(g) > 1]
    types = rg_type_filter(['--type', kind]) if kind else (lambda name: True)
    return lambda parts: (not includes or any(fnmatch.fnmatch(parts[-1], b) for i in includes
                                              for b in braces(i))) \
        and not any(fnmatch.fnmatch(p, e) for p in parts for e in excludes) and types(parts[-1])


def grep_tool_folder(path, cwd, globs, kind):
    """The block message for Grep in content mode on a folder (the working folder when path
    is empty) holding a secret file that its glob and type do not leave out."""
    shown = path or str(cwd)
    root = os.path.normpath(os.path.join(str(cwd), os.path.expanduser(path or '.')))
    keep = grep_tool_keep(globs, kind)
    selection = ['--hidden', '--no-follow']
    for name in GREP_TOOL_SKIP:
        selection += ['--glob', '!' + name]
    selection += ['--type', kind] if kind else []
    for glob in globs:
        selection += ['--glob', glob]
    # rg itself says what Grep reads (.gitignore included); the config list stands in only
    # when it cannot finish
    found = rg_secret(selection, root, cwd)
    if found == UNCHECKED:
        found = listed_reached(root, keep)
        if not found and not any(keep(sample) for sample in SECRET_SAMPLE_PATHS):
            return None
        if not found:
            return secret_message((SECRET_GREP_UNCHECKED_MESSAGE, {'root': shown}))
    if found:
        return secret_message((SECRET_GREP_MESSAGE, {'root': shown, 'path': found}))
    return None


def shell_text(command):
    if isinstance(command, list):
        return command[-1] if command[:1] and command[0].endswith('sh') else ' '.join(command)
    return command if isinstance(command, str) else ''


def cmd_hook():
    try:
        payload = json.load(sys.stdin)
        tool_input = payload.get('tool_input') or {}
    except (ValueError, AttributeError):
        return 0  # nothing to read; never leave the agent stuck
    config = load_config()
    set_listed(config['secret_paths'])
    cwd = payload.get('cwd') or os.getcwd()
    cwd = cwd if os.path.isdir(cwd) else os.getcwd()
    secret = secret_tool_problem(payload.get('tool_name'), tool_input, cwd)
    if secret:
        print(secret, file=sys.stderr)
        return 2
    if payload.get('tool_name') in FILE_TOOLS:
        problem = vm_file_problem(tool_input.get(FILE_TOOLS[payload['tool_name']]), cwd)
        if problem:
            print(problem, file=sys.stderr)
            return 2
        return 0
    if payload.get('tool_name') in ('Grep', 'Glob'):
        path = tool_input.get('path')
        root = (path.rstrip('/') or '/') if isinstance(path, str) and path else None
        if root in config['roots']:
            print(SCAN_MESSAGE.format(root=root), file=sys.stderr)
            return 2
        return 0
    command = shell_text(tool_input.get('command'))
    root = scan_root(command, config['roots'])
    if root:
        print(SCAN_MESSAGE.format(root=root), file=sys.stderr)
        return 2
    secret = secret_problem(command, cwd)
    if secret:
        print(secret_message(secret), file=sys.stderr)
        return 2
    heredoc = expanding_heredoc(command)
    if heredoc:
        print(HEREDOC_MESSAGE.format(name=heredoc[0], what=heredoc[1]), file=sys.stderr)
        return 2
    deleting = risky_delete(command, cwd)
    if deleting:
        print(deleting[0].format(**deleting[1]), file=sys.stderr)
        return 2
    repo = repo_install(command, cwd)
    if repo:
        print(INSTALL_MESSAGE.format(repo=repo, script=repo / INSTALL_SCRIPT), file=sys.stderr)
        return 2
    killer = pattern_kill(command)
    if killer:
        print(KILL_MESSAGE.format(tool=killer), file=sys.stderr)
        return 2
    live = dict(os.environ, HOME=os.path.realpath(Path.home()))
    if hcom := hcom_problem(command, cwd, live):
        print(hcom, file=sys.stderr)
        return 2
    vm = vm_problem(command, cwd)
    if vm:
        print(vm, file=sys.stderr)
        return 2
    if unlimited_tests(command) and memory_limit_usable():
        print(TEST_MESSAGE.format(limit=config['test_memory']), file=sys.stderr)
        return 2
    where = load_problem(command, cwd, config['cores'])
    if where:
        cores = config['cores']
        print(LOAD_MESSAGE.format(where=where, cores=cores, last=cores - 1, quota=cores * 100), file=sys.stderr)
        return 2
    return 0


# ---------------------------------------------------------------- install

HOOK_COMMAND = shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), 'hook'])
GROUP_NAME = 'host-guard'
BACKUP_PREFIX = '.host-guard-backup-'
MATCHER = {'claude': 'Bash|Grep|Glob|Read|Write|Edit|NotebookEdit', 'codex': 'Bash'}


def is_hook_handler(handler):
    """A handler running some copy of this script's hook, wherever it is installed."""
    if not isinstance(handler, dict) or not isinstance(handler.get('command'), str):
        return False
    try:
        words = shlex.split(handler['command'])
    except ValueError:
        return False
    return any(os.path.basename(word) == SCRIPT.name for word in words) \
        and words[-1:] == ['hook']


def settings_path(client, claude_settings, codex_home):
    if client == 'codex':
        home = codex_home or os.environ.get('CODEX_HOME') or '~/.codex'
        return Path(home).expanduser().resolve() / 'hooks.json'
    if claude_settings:
        return Path(claude_settings).expanduser().resolve()
    home = os.environ.get('CLAUDE_CONFIG_DIR') or '~/.claude'
    return Path(home).expanduser().resolve() / 'settings.json'


def updated_config(config, client, action):
    """A copy of config with this hook installed or removed under PreToolUse."""
    if not isinstance(config, dict) or not isinstance(config.get('hooks', {}), dict):
        raise ValueError('expected a JSON object whose "hooks" is an object')
    updated = copy.deepcopy(config)
    if action == 'uninstall' and 'PreToolUse' not in updated.get('hooks', {}):
        return updated
    events = updated.setdefault('hooks', {})
    groups = events.setdefault('PreToolUse', [])
    if not isinstance(groups, list) or any(not isinstance(g, dict) for g in groups):
        raise ValueError('expected PreToolUse to be a list of matcher groups')
    for group in groups:
        if 'hooks' in group and not isinstance(group['hooks'], list):
            raise ValueError('expected every PreToolUse group to hold a "hooks" list')
    mine = [(group, handler) for group in groups for handler in group.get('hooks', [])
            if is_hook_handler(handler)]
    if action == 'install':
        handler = {'type': 'command', 'command': HOOK_COMMAND}
        if len(mine) > 1:
            raise ValueError('the host-guard hook is listed more than once; inspect the file')
        if mine:
            group, existing = mine[0]
            existing.update(handler)  # a moved skill gets the new path; other fields stay
            if all(is_hook_handler(h) for h in group['hooks']):
                group['matcher'] = MATCHER[client]
        else:
            group = {'matcher': MATCHER[client], 'hooks': [handler]}
            if client == 'codex':
                group = {'name': GROUP_NAME, **group}
            groups.append(group)
        return updated
    for group, handler in mine:
        group['hooks'].remove(handler)
    emptied = [group for group, _ in mine
               if not group['hooks'] and set(group) <= {'name', 'matcher', 'hooks'}]
    groups[:] = [g for g in groups if not any(g is e for e in emptied)]
    if not groups:
        del events['PreToolUse']
    return updated


def cmd_configure(action, client, claude_settings, codex_home, preview):
    path = settings_path(client, claude_settings, codex_home)
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    config = json.loads(original) if original is not None else {}
    updated = updated_config(config, client, action)
    if updated == config:
        print(f'No changes: {path}')
        return 0
    before = original.decode() if original is not None else ''
    after = json.dumps(updated, indent=2, ensure_ascii=False) + '\n'
    diff = ''.join(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                                        fromfile=str(path), tofile=str(path)))
    if preview:
        print(diff, end='')
        return 0
    path.parent.mkdir(parents=True, exist_ok=True)
    current = path.read_bytes() if path.exists() else None
    if current != original:
        raise ValueError(f'{path} changed while it was being read; retry')
    if original is not None:
        with tempfile.NamedTemporaryFile(prefix=path.name + BACKUP_PREFIX, dir=path.parent,
                                         delete=False) as backup:
            backup.write(original)
        print(f'Backup: {backup.name}')
    with tempfile.NamedTemporaryFile('w', prefix=path.name + '.', dir=path.parent,
                                     delete=False) as tmp:
        tmp.write(after)
    if original is not None:
        shutil.copymode(path, tmp.name)
    os.replace(tmp.name, path)
    print(diff, end='')
    if client == 'codex':
        print(f'Updated {path}; restart Codex and trust the hook in /hooks')
    else:
        print(f'Updated {path}; restart Claude Code and confirm the hook in /hooks')
    return 0


# ---------------------------------------------------------------- entry

def main(argv=None):
    parser = argparse.ArgumentParser(prog='host-guard.py', description=__doc__.split('\n')[0])
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('hook', help='PreToolUse hook for Claude and Codex; reads the payload on stdin')
    for action in ('install', 'uninstall'):
        config = sub.add_parser(action, help=f'{action} the hook in a client\'s settings')
        config.add_argument('--client', choices=('claude', 'codex'), required=True)
        config.add_argument('--claude-settings', metavar='PATH',
                            help='default: $CLAUDE_CONFIG_DIR/settings.json or '
                                 '~/.claude/settings.json')
        config.add_argument('--codex-home', metavar='DIR', help='default: $CODEX_HOME or ~/.codex')
        config.add_argument('--preview', action='store_true', help='show the diff, write nothing')
    args = parser.parse_args(argv)
    if args.action == 'hook':
        return cmd_hook()
    try:
        return cmd_configure(args.action, args.client, args.claude_settings,
                             args.codex_home, args.preview)
    except (OSError, ValueError) as exc:
        print(f'host-guard: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
