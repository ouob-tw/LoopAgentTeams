"""Hold a reply to the user that names tickets without a link (#948), whatever LAT mode the session is in.

The reason carries the finished `票號連結：…` line, so the model adds that line and rewrites nothing.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

PREFIX = '票號連結：'
LEAVE_OUT = 'leave out a number that is not a ticket of that repo'
FENCE = re.compile(r'\s*(`{3,}|~{3,})(.*)')
CODE = re.compile(r'(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)')
LINK = re.compile(r'\[(?:[^\[\]]|\[[^\[\]]*\])*\](?:\([^)\n]*\)|\[[^\]\n]*\])')
URL = re.compile(r'https?://[!-~]+')  # Printable ASCII only: Chinese text right after a URL is not part of it.
# `C#`, `PKCS#8`, `owner/repo#8`, `&#39;` and `#000` are no tickets; `#887/#888` is two.
TICKET = re.compile(r'(?<![0-9A-Za-z_#&])(?<![A-Za-z_-]/)#([1-9][0-9]{0,5})(?![0-9A-Za-z_])')
# Numbers of other lists that replies also write as #N: pd approvals, retro entries, PRs of the code repo.
OTHERS = ('pd', 'requests?', 'PRs?', 'retro', 'feedback items?', '請求', '編號', '條目', '第')
REPO = re.compile(r'(?:-R|--repo)[\s=]+`?([\w.-]+/[\w.-]+)')
GITHUB = re.compile(r'github\.com[:/]([\w.-]+/[\w.-]+?)(?:\.git)?/?\s')
AUTOMATION = re.compile(r'auto(?:chk)?-[0-9a-f]{10}-[0-9a-f]{6}')  # The board's automation and checking agents.
ISSUE_URL = re.compile(r'https?://github\.com/[\w.-]+/[\w.-]+/issues/[0-9]+')
DAY, RETRY = 86400, 3600


def bare(text, projects=()):
    """Ticket numbers in a reply that are neither linked nor quoted, in order, each once.

    A number the reply labels as another list's or another project's (`pd #5`, `Morari #34、#41`) is
    dropped wherever it appears in that reply.
    """
    kept, fence = [], None
    for line in text.splitlines():
        mark = FENCE.match(line)
        if fence:
            if mark and mark[1].startswith(fence) and not mark[2].strip():
                fence = None
        elif mark and not (mark[1][0] == '`' and '`' in mark[2]):
            fence = mark[1]
        elif not line.lstrip().startswith('>'):
            kept.append(URL.sub(' ', LINK.sub(' ', CODE.sub(' ', line))))
    text = '\n'.join(kept)
    labels = '|'.join([*OTHERS, *map(re.escape, projects)])
    other = re.compile(rf'(?<![0-9A-Za-z_-])(?:{labels})(?:[ ]?的)?[ ]?[(（]?((?:[ ]?[、,，/]?[ ]?#[0-9]+)+)|(#[0-9]+)[ ]?請求', re.I)
    foreign = {n for match in other.finditer(text) for n in re.findall('[0-9]+', match[1] or match[2])}
    return [int(n) for n in dict.fromkeys(TICKET.findall(text)) if n not in foreign]


def neighbours(workspace):
    """Names of the other Git projects beside this one; `<name> #N` is their ticket, not ours."""
    workspace = Path(workspace)
    try:
        return [p.name for p in workspace.parent.iterdir() if p.name != workspace.name and (p / '.git').exists()]
    except OSError:
        return []


def tracker(workspace):
    """The GitHub repo holding the workspace's tickets, or None when its tracker doc does not tell."""
    try:
        text = (Path(workspace) / 'docs/agents/issue-tracker.md').read_text()
    except (OSError, UnicodeError):
        return None
    if match := REPO.search(text):  # The first one: later ones may name the code repo.
        return match[1]
    if not re.match(r'\s*# Issue tracker: GitHub\s*(?:\n|$)', text):
        return None
    remotes = subprocess.run(['git', 'remote', '-v'], cwd=workspace, text=True, capture_output=True, timeout=10).stdout
    repos = set(GITHUB.findall(remotes))
    return repos.pop() if len(repos) == 1 else None


def newest(repo, cache):
    """The tracker's highest ticket number, asked once a day; the last known one while gh fails."""
    from lat_session import write
    try:
        known = json.loads(cache.read_text())
    except (OSError, ValueError):
        known = {}
    known = known if isinstance(known, dict) else {}
    entry = known.get(repo) if isinstance(known.get(repo), dict) else {}
    if time.time() < entry.get('next', 0) <= time.time() + DAY:
        return entry.get('max')
    try:
        query = f'repos/{repo}/issues?state=all&per_page=1&sort=created&direction=desc'
        result = subprocess.run(['gh', 'api', query], text=True, capture_output=True, timeout=10, check=True)
        entry = dict(max=int(json.loads(result.stdout)[0]['number']), next=time.time() + DAY)
    except (OSError, ValueError, LookupError, TypeError, subprocess.SubprocessError):
        entry = dict(max=entry.get('max'), next=time.time() + RETRY)
    write(cache, dict(known, **{repo: entry}))
    return entry['max']


def to_user(client, payload):
    """Whether a person reads this reply: no HCOM worker, board automation, sub-agent or print-mode run."""
    from lat_autostart import user_facing
    if not user_facing(payload) or AUTOMATION.match(os.environ.get('HCOM_TAG', '')):
        return False
    if client == 'claude':
        return not os.environ.get('CLAUDE_CODE_ENTRYPOINT', '').startswith('sdk')
    try:
        with open(payload['transcript_path']) as stream:
            source = json.loads(stream.readline())['payload'].get('source')
    except (OSError, ValueError, LookupError, TypeError, AttributeError):
        return True
    return source != 'exec' and not isinstance(source, dict)  # A dict names the parent of a sub-agent.


def line(client, payload, workspace, state, controller=False):
    """The link line this Stop has to be held for, or None. `workspace` is only called when needed.
    agy does not tell a print-mode run (an advisor's vote) from a conversation, so there only an
    active controller's replies are checked."""
    message = payload.get('last_assistant_message')
    if (client == 'agy' and not controller or payload.get('stop_hook_active') or not isinstance(message, str)
            or not to_user(client, payload)):
        return None
    if not bare(message) or ISSUE_URL.search(message):
        return None  # One ticket link anywhere is enough: holding again for the rest only repeats the reply.
    folder = workspace()
    numbers = bare(message, neighbours(folder))
    repo = tracker(folder) if numbers else None
    top = newest(repo, state / 'newest-ticket.json') if repo else None
    links = [f'[#{n}](https://github.com/{repo}/issues/{n})' for n in numbers if top and n <= top]
    return PREFIX + '、'.join(links) if links else None


def added(marker, payload, expected=None):
    """Whether this Stop only adds the line asked for after a reply that passed every other check."""
    try:
        asked = marker.exists()
        marker.unlink(missing_ok=True)
    except OSError:
        return False
    message = payload.get('last_assistant_message')
    if not asked or not isinstance(message, str):
        return False
    if expected is not None:
        return message.strip() == expected
    return bool(payload.get('stop_hook_active') and message.strip().startswith(PREFIX)
                and '\n' not in message.strip())


def merge(output, needed, marker):
    """The Stop hook's answer with the link line added to whatever the other checks said."""
    try:
        answer = json.loads(output) if output.strip() else {}
        if not isinstance(answer, dict):
            raise ValueError('not an object')
    except ValueError as error:
        print(f'LAT ticket link check skipped, unreadable hook output: {error}', file=sys.stderr)
        return output
    if answer.get('decision') == 'block':
        answer['reason'] = (f"{answer.get('reason', '')}\n\nThe reply also names tickets without a link. "
                            f'Put this line before the last line ({LEAVE_OUT}):\n{needed}')
    else:
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        answer.update(decision='block', reason='The reply names tickets without a link. Reply with exactly this one '
                                               f'line and nothing else; do not repeat the reply ({LEAVE_OUT}):\n{needed}')
    return json.dumps(answer, ensure_ascii=False) + '\n'
