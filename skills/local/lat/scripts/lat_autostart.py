"""Start LAT from the user's own prompt (#933), decided by code rather than the model.

`/lat` (or `/lat2`, `$lat` on Codex) activates LAT 2 in the hook and `/lat-legacy` activates legacy
LAT. In a LAT workspace a change request in an inactive user-facing session gets a start
instruction; until the session activates, file edits, commits and dispatches are refused.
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
REQUEST = re.compile(
    r'修(?:正|復|改|好|掉|一下)|修.{0,30}?(?:bug|錯誤|問題|壞)|改(?:成|為|掉|一下|善|好|寫|版)|新增|加(?:上|入|一個|個)'
    r'|增加|移除|刪(?:除|掉)|拿掉|調整|換成|移到|放到|搬到|部署|上線|實作|重構|做(?:一個|個)|建立|開發|新需求|bug'
    r'|\b(?:fix|add|implement|change|remove|refactor|deploy|build|create|update|rename|migrate)\b', re.I)
QUESTION = re.compile(r'[?？]\s*$|嗎|呢\s*$|為什麼|為啥|怎麼(?:會|了|樣)|是不是|有沒有|能不能'
                      r'|^\s*(?:what|why|how|does|do|is|are|where|which|who)\b', re.I)
ORDER = re.compile(r'幫我|請|麻煩|順便|你去|給我|我要|我想要|需要你|please|can you|could you', re.I)
EDIT_TOOLS = {'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'}
CHANGE_COMMAND = re.compile(
    r'\bgit\s+(?:-C\s+\S+\s+)?(?:commit|merge|push|cherry-pick|rebase)\b|\bapply_patch\b|\bsed\s+(?:-\w+\s+)*-i|\bperl\s+-\w*i'
    r'|\bhcom\s+(?:\d+\s+)?(?:claude|codex|gemini|opencode|pi|f|r)\b|--hcom-prompt|spawn\.py|lat(?:\.py)?\s+dispatch|lat-dispatch'
    r'|(?<![0-9&>])>>?\s*(?!&|/dev/|/tmp/)[^\s|&;<>]+')


def command(prompt):
    """The skill a prompt starts with: 'lat' (LAT 2), 'lat-legacy' or None."""
    match = COMMAND.match(prompt) if isinstance(prompt, str) else None
    if match:
        return 'lat-legacy' if 'lat-legacy' in match.groups() else 'lat'


def change_request(prompt):
    text = unicodedata.normalize('NFKC', prompt)[:4000].strip()
    if not text or text.startswith('<'):
        return False  # HCOM deliveries and client notices are not the user's requests.
    if not REQUEST.search(text):
        return False
    return not QUESTION.search(text) or bool(ORDER.search(text))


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
    return session_file.parents[1] / 'autostart' / session_file.name


def load(session_file):
    try:
        value = json.loads(state_path(session_file).read_text())
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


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
        return (f'LAT hook: the {name} controller did NOT start for this session.\n{output}\n'
                f'Fix the cause above, then run `{shown}` before working on the request.')
    rules = '' if legacy else f' Rules: {SKILL}.'
    return (f'LAT hook: started the {name} controller for this session with `{shown}`; do not run it again.'
            f'{rules}\n{output}')


def context(text):
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='UserPromptSubmit', additionalContext=text)),
                     ensure_ascii=False))


def prompt(client, payload, session_file, legacy_only):
    """UserPromptSubmit for a session without an active LAT 2 record. False: hand on to legacy."""
    text, sid = payload.get('prompt'), payload.get('session_id')
    workspace = root(payload.get('cwd'))
    if skill := command(text):
        save(session_file, pending=False, opted_out=False)
        return context(activate(client, sid, workspace, skill == 'lat-legacy' or legacy_only))
    if legacy_only:
        return False
    if not isinstance(text, str) or not user_facing(payload):
        return
    folder = lat_folder(workspace)
    if not folder or (folder / 'autostart-off').exists():
        return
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
                       f'with `{shown}`. File edits, commits and dispatches are refused until then. If the user '
                       f'does not want LAT here, they can say 不用 LAT.')
    if state.get('pending'):
        return context(f'LAT hook: an earlier change request is still waiting for LAT. Start it with `{shown}` '
                       f'before changing files or dispatching.')


def guard(client, payload, session_file):
    """PreToolUse for an inactive session: refuse changes after an unanswered start instruction."""
    if not load(session_file).get('pending') or load(session_file).get('opted_out') or not user_facing(payload):
        return 0
    tool, given = payload.get('tool_name'), payload.get('tool_input') or {}
    shell = given.get('command') if isinstance(given, dict) else None
    if isinstance(shell, list):
        shell = shlex.join(map(str, shell))
    if tool not in EDIT_TOOLS and not (isinstance(shell, str) and CHANGE_COMMAND.search(shell)):
        return 0
    workspace = root(payload.get('cwd'))
    print(f'Blocked: the user asked for a change in a LAT workspace and LAT is not active in this session. '
          f'Start it first with `{activate_command(client, workspace)}`, or ask the user whether to go '
          f'without LAT (they say 不用 LAT).', file=sys.stderr)
    return 2
