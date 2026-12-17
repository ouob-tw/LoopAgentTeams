"""Start LAT from the user's own prompt (#933), decided by code rather than the model.

`/lat` (or `/lat2`, `$lat` on Codex) activates LAT 2 in the hook and `/lat-legacy` activates legacy
LAT. In a LAT workspace a change request in an inactive user-facing session gets a start
instruction; until the session activates, only known read-only commands run.
`.lat/autostart-off` turns this off for a workspace, `不用 LAT` for one session.
"""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import unicodedata

LAT = Path(__file__).resolve().with_name('lat.py')
SKILL = LAT.parents[1] / 'SKILL.md'
COMMAND = re.compile(r'\s*(?:<command-message>[^<]*</command-message>\s*)?'
                     r'(?:<command-name>/(lat|lat2|lat-legacy)</command-name>|[/$](lat|lat2|lat-legacy)(?=\s|$))')
OPT_OUT = re.compile(r'(?:不用|不要|別用|不需要|免|先不)\s*(?:開|啟用|走|用)?\s*LAT|\b(?:no|without|skip)\s+LAT\b', re.I)
# Per clause: a change verb always counts. A word that also names a thing counts unless it is followed
# by a noun (部署紀錄, deploy logs) or comes after a lookup verb (查一下更新紀錄, explain the build).
CHANGE = re.compile(
    r'修(?:正|復|改|好|掉|一下)|修.{0,30}?(?:bug|錯誤|問題|壞)|改(?:成|為|掉|一下|善|好|寫|版|大|小|用|名)'
    r'|把.{1,30}?(?:改|換|移|放|拿掉|刪|加|調)|新增|加(?:上|入|一個|個)|增加|移除|刪(?:除|掉)|拿掉|調整|換成|移到|放到|搬到'
    r'|做(?:一個|個)|新需求|\b(?:fix|add|implement|change|remove|refactor|rename|migrate)\b', re.I)
WEAK = re.compile(r'部署|上線|建立|更新|實作|重構|開發|bug|\b(?:deploy|build|create|update)\b', re.I)
NOUN = re.compile(r'\s*(?:紀錄|記錄|歷史|日誌|(?:logs?|history)(?![\w.]))', re.I)
LOOKUP = re.compile(r'查|看看|看一下|找|說明|解釋|告訴我|列出|\b(?:check|look|explain|show|list|find)\b', re.I)
CLAUSE = re.compile(r'[，。；;,.!！\n]|然後|接著|之後|再|並且?|\b(?:and|then)\b', re.I)
QUESTION = re.compile(r'[?？]\s*$|嗎|呢\s*$|為什麼|為啥|怎麼|是不是|有沒有|能不能'
                      r'|^\s*(?:what|why|how|does|do|is|are|where|which|who)\b', re.I)
ORDER = re.compile(r'幫我|請(?!問)|麻煩|順便|你去|給我|我要|我想要|需要你|please|can you|could you', re.I)
CHANGE_TOOLS = {'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'Agent', 'Task'}
# While a start instruction is open only these read-only programs run; anything else waits for LAT.
READERS = {'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'cut', 'tr', 'pwd', 'echo', 'printf',
           'true', 'false', 'test', '[', 'stat', 'which', 'type', 'du', 'df', 'diff', 'cmp', 'jq', 'realpath',
           'readlink', 'dirname', 'basename', 'id', 'whoami', 'uname', 'ps', 'cd', 'nl', 'column', 'md5sum',
           'sha256sum', 'sleep', 'set'}
HCOM_READS = {'list', 'events', 'transcript', 'status', 'listen', 'help', '--help'}
GIT_READS = {'status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'grep', 'describe',
             'shortlog', 'cat-file', 'merge-base', 'for-each-ref', 'name-rev', 'rev-list', 'check-ignore',
             'count-objects', 'var', 'help', 'version'}
GIT_LISTS = {'stash': {'list', 'show'}, 'worktree': {'list'}, 'remote': {'show', 'get-url'},
             'config': {'--get', '--get-all', '--list', '-l', '--get-regexp'}, 'reflog': {'show'}}
GH_READS = {'view', 'list', 'status', 'diff', 'checks', 'search'}
FIND_WRITES = {'-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'}
# Short flags (alone or clustered) and long options that make `git branch` or `git tag` change refs.
REF_WRITES = {'branch': ('dDmMcCfut', {'--delete', '--move', '--copy', '--force', '--set-upstream-to', '--track',
                                       '--unset-upstream', '--edit-description', '--create-reflog'}),
              'tag': ('asufdmFe', {'--annotate', '--sign', '--local-user', '--force', '--delete', '--message',
                                   '--file', '--edit', '--create-reflog'})}
REF_VALUES = {'--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'}
REF_READS = {'branch': ('l', {'--list'}), 'tag': ('lv', {'--list', '--verify'})}  # Listing or verifying.
SED_ADDRESS = r'(?:\d+|\$|/[^/\n]*/)'
SED_READ = re.compile(rf'(?:{SED_ADDRESS}(?:\s*,\s*{SED_ADDRESS})?)?\s*!?\s*[pdq=]?')
BINDINGS = {'for', 'select', 'case', 'esac', 'in'}
KEYWORDS = {'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}'}
WRAPPERS = {'sudo', 'env', 'command', 'nohup', 'time', 'timeout', 'nice', 'exec', 'xargs'}
WRAPPER_VALUES = {'sudo': {'-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--chdir'},
                  'env': {'-u', '-C', '-S', '--unset', '--chdir'}, 'timeout': {'-s', '-k', '--signal', '--kill-after'},
                  'nice': {'-n', '--adjustment'},
                  'xargs': {'-I', '-L', '-n', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs'}}
SHELLS = {'sh', 'bash', 'zsh', 'dash'}
OPERATORS = {'|', '||', '&', '&&', ';', ';;', '(', ')', '\n', '|&'}


def command(prompt):
    """The skill a prompt starts with: 'lat' (LAT 2), 'lat-legacy' or None."""
    match = COMMAND.match(prompt) if isinstance(prompt, str) else None
    if match:
        return 'lat-legacy' if 'lat-legacy' in match.groups() else 'lat'


def change_request(prompt):
    text = unicodedata.normalize('NFKC', prompt)[:4000].strip()
    if not text or text.startswith('<'):
        return False  # HCOM deliveries and client notices are not the user's requests.
    if not any(CHANGE.search(part) or any(not NOUN.match(part, word.end()) and not LOOKUP.search(part[:word.start()])
                                          for word in WEAK.finditer(part)) for part in CLAUSE.split(text)):
        return False
    return not QUESTION.search(text) or bool(ORDER.search(text))


def unquote(word):
    try:
        return ''.join(shlex.split(word)) if word[:1] in ('"', "'") else word
    except ValueError:
        return word


def changes(shell, depth=0):
    """Whether a shell command (string or argv list) may change anything: only known reads say no.

    Tokens keep their quotes, so quoted text (rg ">" file) is never an operator or redirect.
    """
    if isinstance(shell, list):
        shell = shlex.join(map(str, shell))
    if not isinstance(shell, str):
        return False
    if depth > 3 or re.search(r'\$\(|`|[<>]\(', shell):
        return True  # Command substitution runs commands this check cannot see.
    try:
        lexer = shlex.shlex(shell, posix=False, punctuation_chars='();<>|&\n')
        lexer.whitespace, lexer.whitespace_split, lexer.commenters = ' \t\r', True, ''
        # A newline glued to other operator characters (`&&\n`, `\n>`) is its own boundary.
        words = [part for word in lexer for part in (re.split(r'(\n)', word) if set(word) <= set('();<>|&\n')
                                                      else [word]) if part]
    except ValueError:
        return True  # Unreadable while a start instruction is open: ask for LAT first.
    segment, comment = [], False
    for word in [*words, '\n']:
        # Runs of operator characters such as `&&` plus a newline arrive as one token.
        operator = word in OPERATORS or word and set(word) <= set('();|&\n')
        if comment and not (operator and '\n' in word):
            continue
        comment = False
        if not operator:
            if word.startswith('#'):  # A comment runs to the end of its line.
                comment = True
                continue
            segment.append(word)
            continue
        if segment and writes(segment, depth):
            return True
        segment = []
    return False


def writes(words, depth):
    for index, word in enumerate(words[:-1]):
        target = unquote(words[index + 1])
        if word in ('>', '>>', '>|', '>&', '&>', '&>>', '<>') and not target.startswith(('/dev/', '/tmp/')) \
                and not (word == '>&' and re.fullmatch(r'\d+|-', target)
                         or word == '>' and re.fullmatch(r'&(?:\d+|-)', target)):
            return True  # `2>&1` only duplicates a descriptor; `>& file` writes one.
    words = [w for w in words if w not in ('<', '>', '>>', '>|', '&')]
    assigned = False
    while words:
        name = Path(unquote(words[0])).name
        if words[0] in BINDINGS:
            return False  # `for x in ...` and `case ... in` only bind names; their bodies are checked.
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*=.*', words[0]) or words[0] in KEYWORDS:
            assigned |= '=' in words[0]
            words = words[1:]
            continue
        if name not in WRAPPERS:
            break
        words = words[1:]
        while words and unquote(words[0]).startswith('-'):
            option, words = unquote(words[0]), words[1:]
            if name == 'env' and option.startswith(('-S', '--split-string')):
                return True
            if option in WRAPPER_VALUES.get(name, ()):
                words = words[1:]
        if name == 'timeout':
            words = words[1:]  # The duration.
    if assigned:
        return True  # Variables such as GIT_EXTERNAL_DIFF or PAGER can make a later read run a program.
    if not words:
        return False
    name, rest = Path(unquote(words[0])).name, [unquote(w) for w in words[1:]]
    if name in SHELLS:
        body = next((rest[i + 1] for i, w in enumerate(rest[:-1]) if re.fullmatch(r'-\w*c\w*', w)), None)
        return body is None or changes(body, depth + 1)  # A script file cannot be inspected.
    if name == 'rg' and any(w.startswith('--pre') for w in rest):
        return True
    if name in READERS:
        return False
    if name == 'git':
        while rest and rest[0].startswith('-'):
            if rest[0] not in ('-C', '--no-pager', '-P', '--no-optional-locks') \
                    and not rest[0].startswith(('--git-dir=', '--work-tree=')):
                return True  # -c, --exec-path and the like can run programs.
            rest = rest[2:] if rest[0] == '-C' else rest[1:]
        if any(w.startswith('--output') for w in rest[1:]):
            return True  # diff/log --output and the like write a file.
        if rest and rest[0] in REF_WRITES:
            return ref_change(rest[0], rest[1:])
        if rest and rest[0] == 'remote':
            rest = [rest[0], *(w for w in rest[1:] if w not in ('-v', '--verbose'))]
            return bool(rest[1:]) and rest[1] not in GIT_LISTS['remote']
        if rest and rest[0] in GIT_LISTS:
            return not rest[1:] or rest[1] not in GIT_LISTS[rest[0]]
        return not rest or rest[0] not in GIT_READS
    if name == 'sed':  # Only print, delete and quit scripts: other commands can write or run things.
        scripts = [rest[i + 1] for i, w in enumerate(rest[:-1]) if w in ('-e', '--expression')]
        scripts += [w.split('=', 1)[1] for w in rest if w.startswith('--expression=')]
        options = [w for w in rest if w.startswith('-')]
        if any(not re.fullmatch(r'-[nErsuz]+|-e|--expression=.*|--quiet|--silent|--regexp-extended', w) for w in options):
            return True
        if not scripts:
            scripts = [w for w in rest if not w.startswith('-')][:1]
        return not all(SED_READ.fullmatch(part.strip()) for script in scripts for part in script.split(';'))
    if name == 'sort':
        return any(re.fullmatch(r'-[A-Za-z]*o\S*', w) or w.startswith('--output') for w in rest)
    if name == 'uniq':
        return len([w for w in rest if w == '-' or not w.startswith('-')]) > 1  # A second name is the output.
    if name == 'tee':
        return any(not w.startswith(('-', '/dev/', '/tmp/')) for w in rest)
    if name == 'find':
        return any(w in FIND_WRITES for w in rest)
    if name == 'hcom':  # Sending, launching, resuming and typing into agents all hand out work.
        return not rest or rest[0] not in HCOM_READS and not (rest[0] == 'term' and 'inject' not in rest)
    if name == 'gh':
        return not (len(rest) > 1 and rest[1] in GH_READS)
    # The start command itself: `uv run ... python .../lat.py session activate ...`.
    for index, word in enumerate(words[:-2]):
        if Path(unquote(word)).name == 'lat.py' and [unquote(w) for w in words[index + 1:index + 3]] == ['session', 'activate']:
            return name not in ('uv', 'python', 'python3')
    return True


def ref_change(sub, args):
    """`git branch` and `git tag` list refs unless a change flag or a new name is given."""
    shorts, longs = REF_WRITES[sub]
    listing, named, index = False, False, 0
    while index < len(args):
        word = args[index]
        index += 1
        reads = REF_READS[sub]
        if word in reads[1] or re.fullmatch(r'-[A-Za-z]+', word) and set(word[1:]) & set(reads[0]) \
                and not set(word[1:]) & set(shorts):
            listing = True
        elif word.split('=')[0] in longs or re.fullmatch(r'-[A-Za-z]+', word) and set(word[1:]) & set(shorts):
            return True
        elif word in REF_VALUES:
            index += index < len(args) and not args[index].startswith('-')  # Its optional value.
        elif not word.startswith('-'):
            named = True
    return named and not listing


def user_facing(payload):
    """HCOM workers, advisors and reviewers carry their launcher; native sub-agents an agent_id."""
    return os.environ.get('HCOM_LAUNCHED_BY', '') in ('', 'user') and not payload.get('agent_id')


def root(cwd):
    start = Path(cwd if isinstance(cwd, str) and Path(cwd).is_absolute() else os.getcwd()).resolve()
    return next((p for p in (start, *start.parents) if (p / '.git').exists()), start)


def lat_folder(workspace):
    from lat_ask import shared
    try:
        folder = shared(workspace)
    except (OSError, subprocess.SubprocessError):
        return None
    return folder if folder.is_dir() else None


def state_path(session_file):
    return session_file.parents[1] / 'autostart' / session_file.name  # Also lat_session.clear_start.


def load(session_file):
    try:
        value = json.loads(state_path(session_file).read_text())
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def clear(session_file):
    from lat_session import clear_start
    clear_start(session_file)


def save(session_file, **values):
    from lat_session import write
    write(state_path(session_file), dict(load(session_file), **values))


def activate_command(client, workspace, legacy=False):
    return shlex.join(['uv', 'run', '--no-project', 'python', str(LAT), 'session', 'activate',
                       '--client', client, '--workspace', str(workspace), *(['--legacy'] if legacy else [])])


def activate(client, sid, workspace, legacy):
    from lat_session import CLIENTS
    shown = activate_command(client, workspace, legacy)
    name = 'legacy LAT' if legacy else 'LAT 2'
    try:
        result = subprocess.run([sys.executable, str(LAT), *shlex.split(shown)[5:]], text=True,
                                capture_output=True, timeout=120, cwd=workspace,
                                env=dict(os.environ, **{CLIENTS[client]: sid}))
        output, failed = (result.stdout + result.stderr).strip(), result.returncode != 0
    except (OSError, subprocess.SubprocessError) as error:
        output, failed = str(error), True
    if failed:
        return False, (f'LAT hook: the {name} controller did NOT start for this session.\n{output}\n'
                f'Fix the cause above, then run `{shown}` before working on the request.')
    rules = '' if legacy else f' Rules: {SKILL}.'
    return True, (f'LAT hook: started the {name} controller for this session with `{shown}`; do not run it again.'
            f'{rules}\n{output}')


def context(text):
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='UserPromptSubmit', additionalContext=text)),
                     ensure_ascii=False))


def prompt(client, payload, session_file, legacy_only):
    """UserPromptSubmit for a session without an active LAT 2 or legacy controller."""
    text, sid = payload.get('prompt'), payload.get('session_id')
    workspace = root(payload.get('cwd'))
    if not isinstance(text, str) or not user_facing(payload):
        return
    if skill := command(text):
        # A successful activation clears the start instruction itself; a failed one keeps it.
        return context(activate(client, sid, workspace, skill == 'lat-legacy' or legacy_only)[1])
    folder = lat_folder(workspace)
    if not folder:
        return
    if (folder / 'autostart-off').exists():
        return save(session_file, pending=False) if load(session_file) else None
    if OPT_OUT.search(unicodedata.normalize('NFKC', text)):
        save(session_file, pending=False, opted_out=True)
        return context('LAT hook: the user turned off LAT auto-start for this session; `/lat` turns it back on.')
    state = load(session_file)
    if state.get('opted_out'):
        return
    shown = activate_command(client, workspace)
    if change_request(text):
        save(session_file, pending=True)
        return context(f'LAT hook: this is a change request in a LAT workspace and LAT is not active in this '
                       f'session. Before working on it, follow the lat skill ({SKILL}) and start the controller '
                       f'with `{shown}`. Until then only read-only commands run. If the user '
                       f'does not want LAT here, they can say 不用 LAT.')
    if state.get('pending'):
        return context(f'LAT hook: an earlier change request is still waiting for LAT. Start it with `{shown}` '
                       f'before changing files or dispatching.')


def guard(client, payload, session_file):
    """PreToolUse for an inactive session: refuse changes after an unanswered start instruction."""
    state = load(session_file)
    if not state.get('pending') or state.get('opted_out') or not user_facing(payload):
        return 0
    workspace = root(payload.get('cwd'))
    folder = lat_folder(workspace)
    if not folder or (folder / 'autostart-off').exists():
        return 0
    tool, given = payload.get('tool_name'), payload.get('tool_input') or {}
    shell = given.get('command') if isinstance(given, dict) else None
    if tool not in CHANGE_TOOLS and not changes(shell):
        return 0
    print(f'Blocked: the user asked for a change in a LAT workspace and LAT is not active in this session. '
          f'Start it first with `{activate_command(client, workspace)}`, or ask the user whether to go '
          f'without LAT (they say 不用 LAT).', file=sys.stderr)
    return 2
