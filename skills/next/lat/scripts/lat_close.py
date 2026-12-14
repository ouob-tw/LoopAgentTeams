"""PreToolUse checks adapted from legacy LAT's gh issue close hook."""
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys

from lat_ask import shared
from lat_preauth import prior_promise_problem

UNCHECKED_ITEM = re.compile(r'^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+\[ \][ \t]*(.*)$', re.MULTILINE)
# `<decision ID> r<N>` cited in a close comment.
CITED_DECISION = re.compile(r'(?<![0-9A-Za-z_.-])([A-Za-z0-9][A-Za-z0-9._-]*) r([1-9][0-9]*)'
                            r'(?![0-9A-Za-z_-])')
SHELL_OPERATORS = set(';&|()<>')
GH_TIMEOUT_SECONDS = 20
def unquoted_newlines_end_commands(command):
    """The text with each newline outside quotes turned into `;`, so a line ends a command."""
    out, quote, escaped = [], None, False
    for c in command:
        if escaped:
            escaped = False
        elif c == '\\' and quote != "'":
            escaped = True
        elif quote and c == quote:
            quote = None
        elif not quote and c in '\'"':
            quote = c
        elif not quote and c == '\n':
            c = ';'
        out.append(c)
    return ''.join(out)


def gh_issue_commands(command):
    """`(positionals, repo, comment, body, operators, plain, start, end)` for each `gh` command.

    `body` is `('text', <text>)` for `--body`, `('file', <path>)` for `--body-file`, else
    None; `operators` are the shell operators after the command, in order; `plain` is False
    when something before it (a variable or `env` prefix, `cd`) can change what it does.
    Raises ValueError when the text cannot be split."""
    lexer = shlex.shlex(unquoted_newlines_end_commands(command), posix=True,
                        punctuation_chars=True)
    lexer.whitespace_split = True
    words, found = list(lexer), []
    for index, word in enumerate(words):
        if Path(word).name != 'gh':
            continue
        positionals, repo, comment, body = [], None, '', None
        plain = ((index == 0 or set(words[index - 1]) <= SHELL_OPERATORS) and
                 not {'cd', 'pushd', 'popd'} & set(words[:index]))
        rest = words[index + 1:]
        while rest and not set(rest[0]) <= SHELL_OPERATORS:
            word, rest = rest[0], rest[1:]
            name, joined, value = word.partition('=')
            if name in ('-c', '--comment', '-R', '--repo', '-r', '--reason',
                        '-b', '--body', '-F', '--body-file'):
                if not joined:
                    value, rest = (rest[0], rest[1:]) if rest else ('', rest)
            elif word[:2] in ('-c', '-R', '-r', '-b', '-F') and len(word) > 2:
                name, value = word[:2], word[2:]
            elif not word.startswith('-'):
                positionals.append(word)
            if name in ('-c', '--comment'):
                comment = value
            elif name in ('-R', '--repo'):
                repo = value
            elif name in ('-b', '--body'):
                body = ('text', value)
            elif name in ('-F', '--body-file'):
                body = ('file', value, index == 0)
        found.append((positionals, repo, comment, body, [word for word in words[index + 1:] if set(word) <= SHELL_OPERATORS], plain,
                      index, len(words) - len(rest)))
    return found


def new_body(edit, command, cwd):
    """The text a `gh issue edit` leaves in the issue, or None when the check cannot be sure
    of it: shell expansion in the text, a file that is not a plain file, or a command that
    writes files."""
    kind, value, *lead = edit
    if kind == 'text':
        return None if re.search(r'[$`]', value) else value
    # Only a file nothing else in the command can have rewritten first: the edit leads.
    if value == '-' or re.search(r'>|\btee\b', command) or not lead[0]:
        return None
    path = Path(cwd) / value
    try:
        return path.read_text() if path.is_file() else None
    except (OSError, UnicodeDecodeError):
        return None


def issue_closes(command):
    """`(issue, repo, comment, edits)` for each `gh issue close` in the shell text; `edits`
    are the `gh issue edit` commands of the same issue that come earlier in the command."""
    found, closes = gh_issue_commands(command), []
    for position, (positionals, repo, comment, *_) in enumerate(found):
        if positionals[:2] == ['issue', 'close'] and positionals[2:]:
            after = len(found[position][4])
            # Trust an edit only when it runs right before the close, joined by `&&`, and
            # neither command is changed by a prefix: nothing in between can alter the body.
            edits = [edit[:4] + (edit[4][:len(edit[4]) - after],
                                 edit[5] and found[position][5] and
                                 edit[7] + 1 == found[position][6])
                     for edit in found[:position]
                     if edit[0][:2] == ['issue', 'edit'] and edit[0][2:3] == positionals[2:3]]
            closes.append((positionals[2], repo, comment, edits))
    return closes


def issue_body(issue, repo, cwd):
    """The issue body from gh, or `(None, reason)` when it cannot be read."""
    command = ['gh', 'issue', 'view', issue, '--json', 'body', '-q', '.body']
    if repo:
        command += ['-R', repo]
    try:
        result = subprocess.run(command, cwd=cwd, text=True, capture_output=True,
                                timeout=GH_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError) as error:
        return None, str(error)
    if result.returncode != 0:
        return None, result.stderr.strip() or f'gh exited {result.returncode}'
    return result.stdout, None


EDIT_BODY = 'edit body'


def edit_body(edits, repo, command, cwd):
    """`(body, EDIT_BODY)` when the last earlier `gh issue edit` sets a body the check can
    read and surely runs before the close; else `(None, None)` and the issue is read from
    GitHub as before."""
    setting = [edit for edit in edits if edit[3]]
    if not setting or setting[-1][1] != repo or not setting[-1][5]:
        return None, None
    if set(setting[-1][4]) != {'&&'}:  # the close must run only if the edit succeeded
        return None, None
    body = new_body(setting[-1][3], command, cwd)
    return (body, EDIT_BODY) if body is not None else (None, None)


def close_problem(record, issue, body, comment, edited=False, new=False):
    """Why closing is refused, or None. Unchecked items pass only when the comment cites a
    decision record holding a human answer for that revision."""
    body = re.sub(r'^[ \t]*```.*?^[ \t]*```', '', body, flags=re.MULTILINE | re.DOTALL)
    unchecked = [item.strip() or '(blank)' for item in UNCHECKED_ITEM.findall(body)]
    if not unchecked:
        return None
    decisions = shared(Path(record['workspace'])) / 'decisions'
    cited = [f'{name} r{revision}' for name, revision in CITED_DECISION.findall(comment)
             if (decisions / f'{name}.md').is_file()]
    problems = []
    for basis in cited:
        problem = prior_promise_problem(basis, decisions)
        if problem is None:
            return None
        problems.append(problem)
    items = '\n'.join(f'  - [ ] {item}' for item in unchecked)
    why = ('；'.join(problems) if problems else
           'the close comment (-c/--comment) cites no decision record as `<ID> r<N>`')
    note = ('\nThe items above come from the new body this command sets with `gh issue edit`; '
            'check them off in that body first.' if new else
            '\nThis command also edits the issue, but the check runs before the command, so '
            'that edit has not taken effect yet. Run the check-off edit as its own command, '
            'confirm it, then close in a separate command.' if edited else '')
    return (f'Blocked: issue {issue} still has unchecked acceptance items:\n{items}\n'
            f'Check them off once they have evidence, or close with a comment that cites the '
            f'decision record where the user agreed to drop them ({why}).{note}')


def close_check(record, payload):
    """PreToolUse: refuse `gh issue close` while the issue has unchecked acceptance items."""
    command = payload.get('tool_input', {}).get('command', '')
    if isinstance(command, list):
        # A list runs as is; a shell given `-c <script>` runs its last word.
        command = (str(command[-1]) if command and Path(str(command[0])).name in
                   ('sh', 'bash', 'zsh', 'dash') else shlex.join(map(str, command)))
    if not isinstance(command, str):
        return 0
    try:
        closes = issue_closes(command)
    except ValueError as error:
        if not re.search(r'\bgh\b.*\bissue\b.*\bclose\b', command, re.DOTALL):
            return 0
        print(f'Blocked: this command mentions `gh issue close` but the close check cannot '
              f'read it ({error}). Run `gh issue close` as its own command; for other text '
              'that only mentions it, pass the text from a file or with -m.', file=sys.stderr)
        return 2
    for issue, repo, comment, edits in closes:
        body, error = edit_body(edits, repo, command, payload.get('cwd', record['workspace']))
        if body is None:
            body, error = issue_body(issue, repo, payload.get('cwd', record['workspace']))
        if body is None:
            close_warning(f'讀不到票 {issue} 的內容（{error}）')
            continue
        problem = close_problem(record, issue, body, comment, bool(edits),
                                new=error == EDIT_BODY)
        if problem:
            print(problem, file=sys.stderr)
            return 2
    return 0


def close_warning(detail):
    print(json.dumps({'systemMessage': f'LAT 關票檢查未執行，未攔下：{detail}'},
                     ensure_ascii=False))
