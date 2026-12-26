"""Start LAT from the user's own prompt (#933), decided by code rather than the model.

`/lat` (or `/lat2`, `$lat` on Codex) activates LAT in the hook. In a LAT workspace an inactive user-facing session may make small changes: the hook measures
what the conversation changed in the workspace's repository and refuses more past FILES or LINES (#950).
After a change request, merging, pushing, deploying and installing also wait for LAT.
`.lat/autostart-off` turns this off for a workspace, `不用 LAT` for one session.
"""
from collections import Counter
import hashlib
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
                     r'(?:<command-name>/lat2?</command-name>|[/$]lat2?(?=\s|$))')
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
FILES, LINES, NEAR_LINES = 3, 100, 80  # What a conversation may change without LAT, and when to say so.
START_LAT, SKIP_LAT = '啟動 LAT', '不用 LAT，直接改'
LAT_QUESTION = '要為這次修改啟動 LAT 嗎？'
BOARD_LATE_HEADER = '這是你先前用選單問的問題的回答：那時等看板作答等太久已逾時，使用者後來在看板上作答了。'
QUESTION_TOOLS = {'claude': 'AskUserQuestion', 'codex': 'request_user_input', 'agy': 'ask_question'}
EDIT_TOOLS = {'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'}
CHANGE_TOOLS = EDIT_TOOLS | {'Agent', 'Task'}
AUTOMATION = re.compile(r'auto(?:chk)?-[\w]+-[\w-]+')  # The board's runTag and reviewTag.
EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
DIRTY_LIMIT, READ_LIMIT, TALLY_LIMIT = 2000, 2_000_000, 5000
HEREDOC = re.compile(r'^(.*)<<-?[ \t]*(["\']?)(\w+)\2(.*)\n(?:.*\n)*?[ \t]*\3[ \t]*$', re.M)
COMMITS = re.compile(r'\bgit\b[^\n;|&]*\s(?:commit|cherry-pick|revert|am)\b')
RUNNERS = {'sh', 'bash', 'zsh', 'dash', 'uv', 'uvx', 'python', 'python3', 'pip', 'pip3', 'npm', 'npx', 'pnpm', 'yarn',
           'bun', 'bunx', 'node', 'make', 'just', 'cargo', 'go', 'gem', 'brew', 'apt', 'apt-get', 'docker', 'vercel',
           'wrangler', 'fly', 'flyctl'}
DELIVERY = re.compile(r'(?:deploy|install)(?:\.sh)?')
PACKAGES = {'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'cargo', 'uv'}
PACKAGE_WORDS = {'add', 'i', 'ci', 'sync', 'update', 'upgrade', 'publish'}  # Publishing a demo page is not one.
# Past the limit only these read-only programs run; anything else waits for LAT.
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
    """Whether a prompt starts with the LAT command."""
    return isinstance(prompt, str) and bool(COMMAND.match(prompt))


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
        return any(writes(segment, depth) for segment in segments(shell))
    except ValueError:
        return True  # Unreadable, so it may be anything.


def segments(shell):
    """The simple commands of a shell line as lists of words; ValueError when it cannot be read."""
    lexer = shlex.shlex(shell, posix=False, punctuation_chars='();<>|&\n')
    lexer.whitespace, lexer.whitespace_split, lexer.commenters = ' \t\r', True, ''
    # A newline glued to other operator characters (`&&\n`, `\n>`) is its own boundary.
    words = [part for word in lexer for part in (re.split(r'(\n)', word) if set(word) <= set('();<>|&\n')
                                                  else [word]) if part]
    found, segment, comment = [], [], False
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
        if segment:
            found.append(segment)
        segment = []
    return found


def delivers(shell, depth=0):
    """Whether a shell command merges, pushes, deploys or installs; text it only writes does not count."""
    if isinstance(shell, list):
        shell = shlex.join(map(str, shell))
    if not isinstance(shell, str) or depth > 3:
        return False
    # A heredoc is text unless a shell reads it.
    shell = HEREDOC.sub(lambda m: m[0] if re.search(r'\b(?:sh|bash|zsh|ssh)\b', m[1]) else m[1] + m[4], shell)
    if any(delivers(a or b, depth + 1) for a, b in re.findall(r'\$\(([^()]*)\)|`([^`]*)`', shell)):
        return True
    try:
        found = segments(shell)
    except ValueError:
        return bool(re.search(r'\bgit\b[^\n;|&]*\s(?:merge|push|pull)\b', shell))
    return any(delivery(segment, depth) for segment in found)


def delivery(words, depth):
    while words and (words[0] in KEYWORDS or re.match(r'[A-Za-z_]\w*=', words[0])
                     or Path(unquote(words[0])).name in WRAPPERS):
        name, words = Path(unquote(words[0])).name, words[1:]
        while name in WRAPPERS and words and words[0].startswith('-'):
            words = words[2 if words[0] in WRAPPER_VALUES.get(name, ()) else 1:]
        if name == 'timeout':
            words = words[1:]
    if not words:
        return False
    name, rest = Path(unquote(words[0])).name, [unquote(w) for w in words[1:]]
    if name in SHELLS:
        body = next((rest[i + 1] for i, w in enumerate(rest[:-1]) if re.fullmatch(r'-\w*c\w*', w)), None)
        if body is not None:
            return delivers(body, depth + 1)
    if name == 'git':
        while rest and rest[0].startswith('-'):
            rest = rest[2:] if rest[0] in ('-C', '-c') else rest[1:]
        return rest[:1] in (['merge'], ['push'], ['pull'])
    if name == 'gh':
        return rest[:2] == ['pr', 'merge']
    if DELIVERY.fullmatch(name):
        return True
    plain = [Path(w).name for w in rest if not w.startswith('-')][:5]
    return name in RUNNERS and any(DELIVERY.fullmatch(w) for w in plain) \
        or name in PACKAGES and any(w in PACKAGE_WORDS for w in plain[:2])


def writes(words, depth):
    for index, word in enumerate(words[:-1]):
        target = unquote(words[index + 1])
        if word in ('>', '>>', '>|', '>&', '&>', '&>>', '<>') and not target.startswith(('/dev/', '/tmp/')) \
                and not (word == '>&' and re.fullmatch(r'\d+|-', words[index + 1])):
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


def automated():
    """The board's automation runs and their checkers; a run may still start LAT with `/lat`."""
    return bool(AUTOMATION.fullmatch(os.environ.get('HCOM_TAG', '')))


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


def opt_out(session_file):
    save(session_file, pending=False, opted_out=True, bases={})
    return 'LAT hook: the user turned off LAT auto-start for this session; `/lat` turns it back on.'


def record_card_opt_out(payload, session_file):
    folder = lat_folder(root(payload.get('cwd')))
    if folder and not (folder / 'autostart-off').exists():
        return opt_out(session_file)


def agy_board_answer(payload, answers):
    """Record a board answer to the exact LAT start card before agy resumes."""
    card = [{'question': LAT_QUESTION, 'options': [{'label': START_LAT}, {'label': SKIP_LAT}],
             'multiSelect': False}]
    if (payload['tool_input']['questions'] == card and answers == {LAT_QUESTION: SKIP_LAT}
            and user_facing(payload) and not automated()):
        from lat_session import session_path
        record_card_opt_out(payload, session_path('agy', payload['session_id']))


def question_answer(client, payload, session_file):
    """Use the selected answer from a blocking native card."""
    if payload.get('tool_name') != QUESTION_TOOLS[client] or not user_facing(payload) or automated():
        return
    response = payload.get('tool_response')
    if client == 'claude':
        answers = response.get('answers') if isinstance(response, dict) else None
        opted_out = isinstance(answers, dict) and answers.get(LAT_QUESTION) == SKIP_LAT
    else:
        arguments = payload.get('tool_input')
        questions = arguments.get('questions') if isinstance(arguments, dict) else None
        if not isinstance(questions, list) or len(questions) != 1 or not isinstance(questions[0], dict):
            return
        question = questions[0]
        if question.get('question') != LAT_QUESTION:
            return
        if client == 'agy':
            # Antigravity 1.6 formats the first selected answer as "A1: <option>".
            opted_out = (question.get('options') == [START_LAT, SKIP_LAT]
                         and isinstance(response, dict) and not response.get('error')
                         and response.get('output') == f'A1: {SKIP_LAT}')
        else:
            try:
                answers = json.loads(response).get('answers')
                opted_out = answers.get(question.get('id')) == {'answers': [SKIP_LAT]}
            except (AttributeError, TypeError, ValueError):
                return
    if opted_out and (message := record_card_opt_out(payload, session_file)):
        print(json.dumps(dict(hookSpecificOutput=dict(
            hookEventName='PostToolUse', additionalContext=message)), ensure_ascii=False))


def codex_async_opt_out(text):
    """Return None for ordinary messages and otherwise check only the selected LAT card answer."""
    opening = '<send_user_message_question_reply>'
    closing = '</send_user_message_question_reply>'
    if not text.startswith('<send_user_message_question_reply'):
        return None
    if not text.startswith(opening) or not text.endswith(closing):
        return False
    try:
        replies = json.loads(text[len(opening):-len(closing)])
    except ValueError:
        return False
    if isinstance(replies, dict):
        replies = [replies]
    if not isinstance(replies, list) or len(replies) != 1 or not isinstance(replies[0], dict):
        return False
    reply = replies[0]
    return (reply.get('question') == LAT_QUESTION and reply.get('answer') == SKIP_LAT
            and isinstance(reply.get('questionItemId'), str) and bool(reply['questionItemId']))


def board_late_opt_out(text):
    """Read the choice from lateAnswerMessage, including when the board resends it."""
    if not text.startswith(BOARD_LATE_HEADER):
        return None
    body = text[len(BOARD_LATE_HEADER):]
    if not body.startswith('\n問題：'):
        return False
    # Multiline values from the board have indented continuations, so only labels at
    # the start of a line delimit fields. Match the entire question and answer.
    questions = body.split('\n問題：')[1:]
    return f'{LAT_QUESTION}\n回答：{SKIP_LAT}' in questions


def ask_to_start(client, workspace):
    start = f'If the user chooses {START_LAT}, run `{activate_command(client, workspace)}`.'
    tool = QUESTION_TOOLS[client]
    if client == 'codex':
        tool += ' if available in the current mode, otherwise request_user_input_async if available'
    return (f'Ask the user with {tool}. Ask exactly "{LAT_QUESTION}" '
            f'as a single-choice question with exactly these two option labels in this order: "{START_LAT}" and "{SKIP_LAT}". '
            f'Wait for the answer before choosing how to proceed. {start} '
            f'If the user chooses "{SKIP_LAT}", continue the requested work after the hook records it. '
            f'If no question tool is available, ask in text with the same options and have the user reply 不用 LAT '
            f'to continue without LAT.')


def activate_command(client, workspace):
    return shlex.join(['uv', 'run', '--no-project', 'python', str(LAT), 'session', 'activate',
                       '--client', client, '--workspace', str(workspace)])


def activate(client, sid, workspace):
    from lat_session import CLIENTS
    shown = activate_command(client, workspace)
    try:
        result = subprocess.run([sys.executable, str(LAT), *shlex.split(shown)[5:]], text=True,
                                capture_output=True, timeout=120, cwd=workspace,
                                env=dict(os.environ, **{CLIENTS[client]: sid}))
        output, failed = (result.stdout + result.stderr).strip(), result.returncode != 0
    except (OSError, subprocess.SubprocessError) as error:
        output, failed = str(error), True
    if failed:
        return False, (f'LAT hook: the LAT 2 controller did NOT start for this session.\n{output}\n'
                f'Fix the cause above, then run `{shown}` before working on the request.')
    return True, (f'LAT hook: started the LAT 2 controller for this session with `{shown}`; do not run it again. '
            f'Rules: {SKILL}.\n{output}')


def context(text):
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='UserPromptSubmit', additionalContext=text)),
                     ensure_ascii=False))


def git(repo, *args, raw=False):
    env = {name: value for name, value in os.environ.items() if not name.startswith('GIT_')}
    output = subprocess.run(['git', '--no-optional-locks', '-C', str(repo), *args], capture_output=True,
                            check=True, timeout=10, env=env).stdout
    return output if raw else output.decode('utf-8', 'replace')


def names(text):
    return {name for part in text.split('\0') if (name := part.lstrip('\n')) and counted(name)}


def counted(name):
    """LAT's own records are not the conversation's changes, and a nested repository is not a file."""
    return not name.startswith(('.lat/', '.git/')) and not name.endswith('/')


def tally(data):
    """A file as hashed line counts, so the saved baseline holds no file text. '' marks that it
    exists; a '=' key stands for a binary or very long file with its number of lines."""
    if data is None:
        return {}
    digest = hashlib.blake2b(data, digest_size=8).hexdigest()
    if b'\0' in data[:8000]:
        return {'': 0, f'={digest}': 0}
    lines = data.splitlines()
    if len(lines) > TALLY_LIMIT:
        return {'': 0, f'={digest}': len(lines)}
    return {'': 0, **Counter(hashlib.blake2b(line, digest_size=8).hexdigest() for line in lines)}


def read(path):
    try:
        if path.is_symlink():
            return os.fsencode(os.readlink(path))
        if not path.is_file():
            return None
        if path.stat().st_size > READ_LIMIT:
            return b'\0%d %d' % (path.stat().st_size, path.stat().st_mtime_ns)
        return path.read_bytes()
    except OSError:
        return None


def delta(before, after):
    """Added plus deleted lines, or None when nothing changed."""
    if before == after:
        return None
    whole = any(key.startswith('=') for key in (*before, *after))
    if whole and sum(before.values()) and sum(after.values()):
        return 0  # Its lines cannot be compared; the file still counts.
    return sum(abs(after.get(key, 0) - before.get(key, 0)) for key in {*before, *after})


def head(repo):
    try:
        return git(repo, 'rev-parse', '--quiet', '--verify', 'HEAD^{commit}').strip()
    except subprocess.CalledProcessError:
        return EMPTY_TREE  # No commit yet.


def uncommitted(repo):
    """{path: whether it is untracked}"""
    text = git(repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames',
               '--ignore-submodules=all')
    return {part[3:]: part[:2] == '??' for part in text.split('\0') if part and counted(part[3:])}


def common(repo):
    """The repository a checkout belongs to, shared by its worktrees; None when `repo` is not one."""
    try:
        top, folder = git(repo, 'rev-parse', '--show-toplevel', '--git-common-dir').splitlines()
    except (subprocess.CalledProcessError, ValueError):
        return None
    return str((repo / folder).resolve()) if Path(top).resolve() == repo.resolve() else None


def baseline(repo):
    """What the checkout held before this conversation changed it. `kept` maps the paths this
    conversation committed to the commit that held them before."""
    if not (shared := common(repo)):
        return None
    dirty = uncommitted(repo)
    if len(dirty) > DIRTY_LIMIT:
        return dict(common=shared, off=True)  # Too many files to compare on every command.
    return dict(common=shared, head=head(repo), kept={}, dirty={name: tally(read(repo / name)) for name in dirty})


def measure(repo, base, own):
    """{path: lines} changed since the baseline. Commits that arrived without this conversation's own
    commit command (another session's merge, the user's commit, a branch switch) move the baseline."""
    now = head(repo)
    if now != base['head']:
        moved = names(git(repo, 'diff', '--name-only', '-z', '--no-renames', base['head'], now))
        mine = moved & names(git(repo, 'log', '--first-parent', '--no-merges', '--format=', '--name-only', '-z',
                                 '--no-renames', *([f"{base['head']}..{now}"] if base['head'] != EMPTY_TREE
                                                   else [now]))) if own else set()
        for name in mine:
            base['kept'].setdefault(name, base['head'])
        for name in moved - mine:
            base['kept'].pop(name, None)
            base['dirty'].pop(name, None)
        base['head'] = now
    found = {}
    for commit in {now, *base['kept'].values()}:
        for part in git(repo, 'diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
                        '--ignore-submodules=all', commit, '--').split('\0'):
            added, _, rest = part.partition('\t')
            deleted, _, name = rest.partition('\t')
            if name and counted(name) and base['kept'].get(name, now) == commit:
                found[name] = sum(int(n) for n in (added, deleted) if n.isdigit())
    for name, untracked in uncommitted(repo).items():
        if untracked and name not in base['dirty']:
            found[name] = delta(original(repo, base, name), tally(read(repo / name))) or 0
    for name, before in base['dirty'].items():
        found.pop(name, None)
        if (lines := delta(before, tally(read(repo / name)))) is not None:
            found[name] = lines
    return found


def original(repo, base, name):
    if name in base['dirty']:
        return base['dirty'][name]
    commit = base['kept'].get(name, base['head'])
    try:
        size = int(git(repo, 'cat-file', '-s', f'{commit}:{name}'))
        return tally(b'\0' if size > READ_LIMIT else git(repo, 'cat-file', 'blob', f'{commit}:{name}', raw=True))
    except subprocess.CalledProcessError:
        return {}


def edits(tool, given, cwd):
    """{path: its line tally after the edit} for a file tool call."""
    if tool == 'apply_patch':
        patch, found, path = given.get('command') or given.get('input') or '', {}, None
        for line in ('\n'.join(map(str, patch)) if isinstance(patch, list) else str(patch)).splitlines():
            if match := re.match(r'\*\*\* (Add File|Update File|Delete File|Move to): (.+)', line):
                target = Path(cwd, match[2].strip()).resolve()
                if match[1] == 'Move to' and path:
                    found[target], found[path] = found[path], {}
                else:
                    found[target] = Counter(tally(read(target)) if match[1] == 'Update File' else
                                            tally(b'') if match[1] == 'Add File' else {})
                path = target
            elif path and line[:1] in ('+', '-') and found[path]:
                for key in tally(line[1:].encode() + b'\n').keys() - {''}:
                    found[path][key] += 1 if line[0] == '+' else -1
        if not found and isinstance(given.get('file_path'), str):
            found[Path(cwd, given['file_path']).resolve()] = None
        return {path: after and {key: n for key, n in after.items() if n > 0 or key == ''}
                for path, after in found.items()}
    name = given.get('file_path') or given.get('notebook_path')
    if not isinstance(name, str):
        return {}
    path = Path(cwd, name).resolve()
    data = read(path)
    if tool == 'Write':
        return {path: tally(given['content'].encode()) if isinstance(given.get('content'), str) else None}
    if tool == 'NotebookEdit' or b'\0' in (data or b''):
        return {path: None}
    text = (data or b'').decode('utf-8', 'surrogateescape')
    for edit in given['edits'] if isinstance(given.get('edits'), list) else [given]:
        old, new = (edit.get('old_string'), edit.get('new_string')) if isinstance(edit, dict) else (None, None)
        if not isinstance(old, str) or not isinstance(new, str):
            return {path: None}
        text = (text.replace(old, new) if edit.get('replace_all') else text.replace(old, new, 1)) if old else text + new
    return {path: tally(text.encode('utf-8', 'surrogateescape'))}


def ignored(repo, name):
    try:
        git(repo, 'check-ignore', '-q', '--', name)
        return True
    except subprocess.CalledProcessError:
        return False


def remember(bases, repo):
    """The repository's baseline, taken the first time this conversation is seen in it."""
    if str(repo) not in bases:
        try:
            base = baseline(repo)
        except subprocess.TimeoutExpired:
            base = dict(common=None, off=True)  # Do not make every later command wait again.
        if not base:
            return None
        bases[str(repo)] = base
    return bases[str(repo)]


def changed(bases, workspace, targets, own):
    """{(checkout, path): lines} this conversation changed in the workspace's repository, with the
    edits in `targets` as if done; None when those edits all land outside it or in ignored files."""
    here = remember(bases, workspace)
    if not here or here.get('off'):
        return {} if not targets else None
    inside = {}
    for path, after in targets.items():
        repo = root(str(path.parent))
        try:
            name = path.relative_to(repo).as_posix()
        except ValueError:
            continue
        if not (repo / '.git').exists() or repo != workspace and common(repo) != here['common'] \
                or not counted(name) or ignored(repo, name):
            continue
        base = remember(bases, repo)
        if base and not base.get('off'):
            inside[repo, name] = after
    if targets and not inside:
        return None
    found = {}
    for place, base in bases.items():
        if base.get('off') or base['common'] != here['common'] or not Path(place).is_dir():
            continue
        found.update({(Path(place), name): lines for name, lines in measure(Path(place), base, own).items()})
    for (repo, name), after in inside.items():
        if after is None:
            found.setdefault((repo, name), 0)  # The size of the edit is not known.
        elif (lines := delta(original(repo, bases[str(repo)], name), after)) is None:
            found.pop((repo, name), None)
        else:
            found[repo, name] = lines
    return found


def prompt(client, payload, session_file):
    """UserPromptSubmit for a session without an active LAT controller."""
    text, sid = payload.get('prompt'), payload.get('session_id')
    workspace = root(payload.get('cwd'))
    if not isinstance(text, str) or not user_facing(payload):
        return
    if command(text):
        # A successful activation clears the start instruction itself; a failed one keeps it.
        return context(activate(client, sid, workspace)[1])
    folder = lat_folder(workspace)
    if not folder or automated():
        return
    if (folder / 'autostart-off').exists():
        return save(session_file, pending=False, bases={}) if load(session_file) else None
    message = text.strip()
    if client == 'codex':
        if message.startswith('# Context from my IDE setup:\n'):
            message = message.rpartition('\n## My request for Codex:\n')[2].strip()
        if (skip := codex_async_opt_out(message)) is not None:
            return context(opt_out(session_file)) if skip else None
    if (skip := board_late_opt_out(message)) is not None:
        return context(opt_out(session_file)) if skip else None
    if OPT_OUT.search(unicodedata.normalize('NFKC', text)):
        return context(opt_out(session_file))
    state = load(session_file)
    if state.get('opted_out'):
        return
    bases = state.get('bases') or {}
    if str(workspace) not in bases:
        try:
            if remember(bases, workspace):
                save(session_file, bases=bases)
        except (OSError, subprocess.SubprocessError):
            pass  # The guard tries again before the first change.
    if change_request(text):
        save(session_file, pending=True)
        if not state.get('hinted'):
            save(session_file, hinted=True)
            return context('LAT hook: small changes go ahead without LAT; the user can start it with `/lat` if '
                           'this one needs it.')


def guard(client, payload, session_file):
    """PreToolUse for an inactive session: refuse changes once the conversation's total is past the limit."""
    if not user_facing(payload) or automated():
        return 0
    tool, given = payload.get('tool_name'), payload.get('tool_input')
    given = given if isinstance(given, dict) else {}
    shell = None if tool in CHANGE_TOOLS else given.get('command')
    if tool not in CHANGE_TOOLS and not changes(shell):
        return 0
    workspace = root(payload.get('cwd'))
    folder = lat_folder(workspace)
    state = load(session_file)
    if not folder or (folder / 'autostart-off').exists() or state.get('opted_out'):
        return 0
    ways = ask_to_start(client, workspace)
    if state.get('pending') and delivers(shell):
        print(f'Blocked: after a change request, merging, pushing, deploying and installing wait for LAT, and LAT '
              f'is not active in this session. {ways}', file=sys.stderr)
        return 2
    bases = state.get('bases') or {}
    saved = json.dumps(bases, sort_keys=True)
    try:
        targets = edits(tool, given, payload.get('cwd') or os.getcwd()) if tool in EDIT_TOOLS else {}
        found = changed(bases, workspace, targets, state.get('committing'))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'LAT hook: could not measure the changes: {error}', file=sys.stderr)
        return 0
    committing = isinstance(shell, (str, list)) and bool(COMMITS.search(shell if isinstance(shell, str)
                                                                        else ' '.join(map(str, shell))))
    # A call that measured nothing leaves the last commit command to the next measurement.
    committing = committing or found is None and bool(state.get('committing'))
    files, lines = len(found or {}), sum((found or {}).values())
    over = files > FILES or lines > LINES
    near = not over and (files == FILES or lines >= NEAR_LINES) and not state.get('warned')
    if json.dumps(bases, sort_keys=True) != saved or committing != bool(state.get('committing')) or near:
        save(session_file, bases=bases, committing=committing and not over, warned=near or bool(state.get('warned')))
    if over:
        print(f'Blocked: without LAT a conversation may change up to {FILES} files and {LINES} lines in this '
              f'repository; this one is at {files} files and {lines} lines{" with this edit" if targets else ""}. '
              f'{ways}', file=sys.stderr)
        return 2
    if near:
        print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='PreToolUse', additionalContext=(
            f'LAT hook: this conversation has changed {files} files and {lines} lines without LAT; the limit is '
            f'{FILES} files and {LINES} lines. {ways}'))), ensure_ascii=False))
    return 0
