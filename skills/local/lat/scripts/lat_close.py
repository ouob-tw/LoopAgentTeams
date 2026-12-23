"""PreToolUse checks on gh issue close."""
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
from typing import NamedTuple

import lat_ledger
from lat_ask import shared
from lat_preauth import prior_promise_problem

UNCHECKED_ITEM = re.compile(r'^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+\[ \][ \t]*(.*)$', re.MULTILINE)
# `<decision ID> r<N>` cited in a close comment.
CITED_DECISION = re.compile(r'(?<![0-9A-Za-z_.-])([A-Za-z0-9][A-Za-z0-9._-]*) r([1-9][0-9]*)'
                            r'(?![0-9A-Za-z_-])')
SHELL_OPERATORS = set(';&|()<>')
GH_TIMEOUT_SECONDS = 20


class IssueCommand(NamedTuple):
    args: list
    repo: str | None
    comment: str
    body: tuple | None
    plain: bool
    start: int
    end: int
    separator: str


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
    """Parse gh arguments and retain command boundaries for adjacent edits."""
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
        found.append(IssueCommand(positionals, repo, comment, body, plain, index,
                                  len(words) - len(rest), rest[0] if rest else ''))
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
    edits = {}
    for call in gh_issue_commands(command):
        if len(call.args) < 3:
            continue
        # A URL and a bare number may name the same issue. Require a separate
        # close when the spelling differs and the target cannot be proven.
        issue = re.sub(r'^https?://[^/]+/[^/]+/[^/]+/issues/([0-9]+)/?(?:[?#].*)?$', r'\1', call.args[2])
        if call.args[:2] == ['issue', 'edit'] and call.body:
            edits[issue] = call
        if call.args[:2] == ['issue', 'close']:
            yield call, edits.get(issue)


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


def close_problem(record, issue, body, comment, new):
    """Why closing is refused, or None. Unchecked items pass only when the comment cites a
    decision record holding a human answer for that revision."""
    body = re.sub(r'^[ \t]*```.*?^[ \t]*```', '', body, flags=re.MULTILINE | re.DOTALL)
    unchecked = [item.strip() or '(blank)' for item in UNCHECKED_ITEM.findall(body)]
    number = re.search(r'([0-9]+)/?$', issue)
    number = number[1] if number else issue
    gaps = qa_gaps(record, number)
    if not unchecked and not gaps:
        return None
    decisions = shared(Path(record['workspace'])) / 'decisions'
    cited = [f'{name} r{revision}' for name, revision in CITED_DECISION.findall(comment)
             if (decisions / f'{name}.md').is_file()]
    problems = []
    for basis in cited:
        problem = prior_promise_problem(basis, decisions)
        if problem is None and not lat_ledger.names_ticket(decisions / f"{basis.split(' r')[0]}.md", number):
            problem = (f'{basis} does not mention #{number}; ask again naming #{number}, or revise the '
                       'card to list it')
        if problem is None:
            return None
        problems.append(problem)
    if not unchecked:
        return (f'Blocked: issue {issue} has unsettled QA results:\n'
                + ''.join(f'  {gap}\n' for gap in gaps)
                + 'Prove them in a new QA row, or record the decision where the user agreed to go on '
                  "without them: `ledger qa-waive <row> --decision '<ID> r<N>'` (the decision must mention "
                  f'#{number}), or cite it in the close comment.'
                + (' ' + '；'.join(problems) if problems else ''))
    items = '\n'.join(f'  - [ ] {item}' for item in unchecked)
    why = ('；'.join(problems) if problems else
           'the close comment (-c/--comment) cites no decision record as `<ID> r<N>`')
    note = ('\nThe items above come from the new body this command sets with `gh issue edit`; '
            'check them off in that body first.' if new else '')
    return (f'Blocked: issue {issue} still has unchecked acceptance items:\n{items}\n'
            f'Check them off once they have evidence, or close with a comment that cites the '
            f'decision record where the user agreed to drop them ({why}).{note}')


def qa_gaps(record, number):
    """Unsettled QA results of this ticket on the controller's ledger; a ledger that cannot be read blocks nothing."""
    try:
        doc = lat_ledger.load(Path(record['ledger']))[1]
        return [lat_ledger.qa_gap_text(row) for row in lat_ledger.qa_gaps(doc, number)]
    except (OSError, ValueError, KeyError, TypeError):
        return []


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
        closes = list(issue_closes(command))
    except ValueError as error:
        if not re.search(r'\bgh\b.*\bissue\b.*\bclose\b', command, re.DOTALL):
            return 0
        print(f'Blocked: this command mentions `gh issue close` but the close check cannot '
              f'read it ({error}). Run `gh issue close` as its own command; for other text '
              'that only mentions it, pass the text from a file or with -m.', file=sys.stderr)
        return 2
    cwd = payload.get('cwd', record['workspace'])
    for close, edit in closes:
        issue = close.args[2]
        if edit:
            # Reading the tracker now would see stale checkboxes. Only trust an
            # adjacent, unconditional body replacement whose success gates close.
            adjacent = (edit.plain and close.plain and edit.repo == close.repo
                        and edit.args[2] == issue
                        and edit.end + 1 == close.start and edit.separator == '&&')
            body = new_body(edit.body, command, cwd) if adjacent else None
            if body is None:
                print(f'Run the edit of issue {issue} separately, then close after checking its body.',
                      file=sys.stderr)
                return 2
        else:
            body, error = issue_body(issue, close.repo, cwd)
            if body is None:
                close_warning(f'讀不到票 {issue} 的內容（{error}）')
                continue
        problem = close_problem(record, issue, body, close.comment, bool(edit))
        if problem:
            print(problem, file=sys.stderr)
            return 2
    return 0


def close_warning(detail):
    print(json.dumps({'systemMessage': f'LAT 關票檢查未執行，未攔下：{detail}'},
                     ensure_ascii=False))
