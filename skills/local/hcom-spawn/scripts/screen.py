"""Screen classifier shared by spawn verification and the LAT stall watcher."""
import json
import os
from pathlib import Path
import re
import sys
from typing import NamedTuple

TRANSCRIPT_TAIL_BYTES = 256 * 1024
CLIENT_PROFILES = {
    'codex': {
        'error': re.compile(
            r'^■\s+(?:(?P<capacity>Selected model is at capacity\b)|'
            r"(?P<usage>You['’]ve hit your usage limit\b|Quota exceeded\b))", re.IGNORECASE),
        'model': re.compile(
            r'^\s*((?:GPT|o)[A-Za-z0-9. -]*?)\s+'
            r'(?:minimal|low|medium|high|xhigh|max|ultra)\s+·', re.IGNORECASE),
    },
    'claude': {
        'primary': re.compile(
            r'^●\s+Usage limit reached\s+·\s+continuing automatically at\b',
            re.IGNORECASE),
        'notice': re.compile(
            r'^Usage limit reached\s+·\s+continuing automatically at\b.*'
            r'·\s+esc to cancel$', re.IGNORECASE),
        'footer': re.compile(r'^\s{2}⚠\s+Usage limit reached\b', re.IGNORECASE),
        'model': re.compile(
            r'^\s*((?:Opus|Sonnet|Haiku|Fable)[A-Za-z0-9. -]*?)\s+'
            r'(?:low|medium|high|max)\s+·', re.IGNORECASE),
    },
}
# Raw crash output starts at column 0; client replies and tool output are prefixed or indented.
CRASH = re.compile(r'^(?:[A-Za-z].*\bpanicked\b|(?:stack )?backtrace\b)', re.IGNORECASE)
LOGIN_LINE = re.compile(r'·\s+Please run /login\s*$', re.IGNORECASE)
LOGIN_COMMAND = re.compile(r'/login\b', re.IGNORECASE)
LOGIN_STATUS_CONTEXT = 'failure:authentication_failed'
LOGIN_MENUS = {
    'codex': ('Choose how you want to use Codex.', '1. Sign in with ChatGPT', 'Press enter to continue'),
    'agy': ('Select login method:', '1. Continue with Google', '↑/↓ Navigate · enter Select'),
}


class QuotaIssue(NamedTuple):
    kind: str
    line: str
    reset_time: object = None


def quota_reset_time(line):
    end = r'(?:\s+·|\s+Continuing shortly\b|\s+esc to cancel\b|\.(?:\s|$)|$)'
    patterns = (
        rf'\blimit resets\s+(.+?){end}',
        rf'\bresets\s+(.+?){end}',
        rf'\bcontinuing automatically at\s+(.+?){end}',
        rf'\btry again at\s+(.+?){end}',
    )
    for pattern in patterns:
        match = re.search(pattern, line, re.IGNORECASE)
        if match:
            return match.group(1).strip().rstrip('.')
    return None


def screen_separator(line):
    stripped = line.strip()
    return len(stripped) >= 3 and set(stripped) == {'─'}


def screen_message(lines, start):
    """Join wrapped text until the next recognizable client UI boundary."""
    parts = [lines[start].strip()]
    model_patterns = tuple(profile['model'] for profile in CLIENT_PROFILES.values())
    for line in lines[start + 1:start + 5]:
        stripped = line.strip()
        if (not stripped or screen_separator(line)
                or stripped.startswith(('Working (', '• ', '› ', '■ ', '● ', '⚠ ', '✻ ', '⏵'))
                or any(pattern.search(line) for pattern in model_patterns)):
            break
        parts.append(stripped)
    return ' '.join(parts)


def claude_primary_is_current(lines, index):
    for line in lines[index + 1:]:
        stripped = line.strip()
        if line.startswith('● ') or stripped.startswith('Working'):
            return False
        if line.startswith('❯ ') and stripped != '❯':
            return False
    return True


def claude_transcript_records(transcript, *, newest_first=False):
    if not isinstance(transcript, (str, Path)):
        return
    path = Path(transcript)
    try:
        with path.open('rb') as stream:
            stream.seek(0, os.SEEK_END)
            size = stream.tell()
            start = max(0, size - TRANSCRIPT_TAIL_BYTES)
            stream.seek(start)
            data = stream.read()
    except OSError:
        return
    lines = data.splitlines()
    if start:
        lines = lines[1:]
    for raw in reversed(lines) if newest_first else lines:
        try:
            record = json.loads(raw)
        except (ValueError, TypeError, RecursionError):
            continue
        if isinstance(record, dict):
            yield record


def current_claude_quota_notice(transcript):
    """Return an unsuperseded Claude system quota notice near transcript EOF."""
    notice = None
    pattern = CLIENT_PROFILES['claude']['notice']
    for record in claude_transcript_records(transcript):
        content = record.get('content')
        if (record.get('type') == 'system'
                and record.get('subtype') == 'informational'
                and record.get('level') == 'notice'
                and isinstance(content, str) and pattern.search(content)):
            notice = content
        elif notice is not None and record.get('type') in ('user', 'assistant'):
            notice = None
    return notice


def claude_login_context(transcript):
    """Return login evidence or reply text from the last Claude transcript entry."""
    latest = next(claude_transcript_records(transcript, newest_first=True), {})
    if latest.get('type') != 'assistant':
        return None, ''
    message = latest.get('message')
    content = message.get('content') if isinstance(message, dict) else None
    if not isinstance(content, list):
        return None, ''
    text = '\n'.join(block['text'] for block in content
                     if isinstance(block, dict) and block.get('type') == 'text'
                     and isinstance(block.get('text'), str))
    if latest.get('isApiErrorMessage') is True:
        return ('Please run /login' if LOGIN_COMMAND.search(text) else None), ''
    return None, text


def crash_is_current(lines, index):
    """A crash is current while no client UI or later error was drawn after it."""
    model_patterns = tuple(profile['model'] for profile in CLIENT_PROFILES.values())
    for line in lines[index + 1:]:
        if (line.startswith(('› ', '❯', '• ', '● ', '■ ', '╭'))
                or line.strip().startswith('Working')
                or any(pattern.search(line) for pattern in model_patterns)):
            return False
    return True


def detect_screen_quota(lines, client, claude_notice=None, input_text=""):
    """Match quota, capacity or crash UI that is the last error on the screen."""
    if not isinstance(lines, list) or any(not isinstance(line, str) for line in lines):
        raise ValueError('hcom term returned invalid screen lines')
    # Every crash line still current belongs to the final crash; report its first line.
    crashes = [index for index, line in enumerate(lines)
               if CRASH.search(line) and crash_is_current(lines, index)]
    if crashes:
        return QuotaIssue('crash', screen_message(lines, crashes[0]))
    profile = CLIENT_PROFILES.get(client.lower())
    if profile is None:
        return None
    if 'error' in profile:
        for index in range(len(lines) - 1, -1, -1):
            match = profile['error'].search(lines[index])
            if match and capacity_is_current(lines, index, input_text):
                message = screen_message(lines, index)
                kind = 'model-capacity' if match.group('capacity') else 'usage-limit'
                return QuotaIssue(kind, message, quota_reset_time(message))
        return None

    separators = [index for index, line in enumerate(lines) if screen_separator(line)]
    status_start = separators[-1] if separators else len(lines)
    footers = [index for index in range(status_start + 1, len(lines))
               if profile['footer'].search(lines[index])]
    footer = footers[-1] if footers else None
    if footer is not None:
        message = screen_message(lines, footer)
        return QuotaIssue('usage-limit', message, quota_reset_time(message))

    primaries = [index for index, line in enumerate(lines)
                 if profile['primary'].search(line)
                 and claude_primary_is_current(lines, index)]
    if primaries:
        message = screen_message(lines, primaries[-1])
        reset = quota_reset_time(message)
        visible_notice = re.sub(r'^●\s+', '', message)
        if (isinstance(claude_notice, str)
                and ' '.join(visible_notice.split()) == ' '.join(claude_notice.split())):
            return QuotaIssue('usage-limit', message, reset)
    return None


def detect_screen_login(lines, client, claude_reply=''):
    """Match the current login error or sign-in menu."""
    if not isinstance(lines, list):
        return None
    client = client.lower()
    if client in LOGIN_MENUS:
        title, option, footer = LOGIN_MENUS[client]
        visible = [line.strip() for line in lines if isinstance(line, str) and line.strip()]
        if visible and visible[-1] == footer and title in visible:
            if any(line.lstrip('> ') == option for line in visible[visible.index(title) + 1:-1]):
                return f'{title} {option}'
        return None
    if client != 'claude':
        return None
    reply = ' '.join(claude_reply.split())
    for index in range(len(lines) - 1, -1, -1):
        line = lines[index]
        if not isinstance(line, str) or not LOGIN_LINE.search(line):
            continue
        message = line.strip().lstrip('●⎿ ')
        if message.startswith(('❯', '>')) or ' '.join(message.split()) in reply:
            continue
        later = [text for text in lines[index + 1:] if isinstance(text, str)]
        if not claude_primary_is_current(lines, index) or any(
                re.search(r'^[✢✳✶✻✽·*]\s+.*esc to interrupt', text.strip()) for text in later):
            return None
        return screen_message(lines, index)
    return None


def hcom_login_issue(info):
    context = info.get('status_context', info.get('context', ''))
    if info.get('status') == 'inactive' and context == LOGIN_STATUS_CONTEXT:
        return f'inactive ({LOGIN_STATUS_CONTEXT})'
    return None


def hcom_quota_issue(info):
    context = info.get('status_context', info.get('context', ''))
    detail = info.get('status_detail', '')
    if (info.get('status') == 'inactive'
            and (context == 'failure:rate_limit' or detail == 'rate_limit')):
        return QuotaIssue('rate-limit', 'inactive (failure:rate_limit)')
    return None


def claude_quota_menu(terminal):
    """Recognize the live bottom dialog, independently of HCOM's listening status."""
    if (terminal.get('ready') is not False or terminal.get('prompt_empty') is not None
            or terminal.get('input_text') is not None):
        return ()
    lines = terminal.get('lines', [])
    if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
        return ()
    separators = [i for i, line in enumerate(lines) if screen_separator(line)]
    if not separators:
        return ()
    block = tuple(line.strip() for line in lines[separators[-1] + 1:] if line.strip())
    if len(block) < 3 or block[0] != 'What do you want to do?':
        return ()
    # A changed quota menu still deserves a fallback notice, but generic questions do not.
    if not any('Stop and wait for limit to reset' in line or 'usage credits' in line
               for line in block):
        return ()
    return tuple(lines[-30:])


def capacity_is_current(lines, index, input_text=''):
    """Same rule as lat-watch: any later reply, error, work or submitted prompt replaces it.

    The last prompt row showing the unsent input_text is the input box, not a new prompt.
    """
    prompts = [i for i in range(index + 1, len(lines)) if lines[i].startswith('› ')]
    typed = (input_text or '').strip().split('\n')[0].strip()
    for i, line in enumerate(lines[index + 1:], index + 1):
        stripped = line.strip()
        if stripped.startswith('Working (') or line.startswith(('• ', '■ ')):
            return False
        if line.startswith('› ') and stripped != '› Ask Codex to do anything':
            shown = stripped[2:].strip()
            if not (typed and shown and i == prompts[-1]
                    and (typed.startswith(shown) or shown.startswith(typed))):
                return False
    return True



def hook_review(lines):
    return next((line.strip() for line in lines if re.fullmatch(
        r'\s*Hooks need review(?: \(\d+ new or changed\))?\s*', line)), None)


def working(data):
    """A live work indicator overrides HCOM's ready, empty composer hints."""
    return any(isinstance(line, str) and re.search(
        r'^(?:Working\s*\(|[✢✳✶✻✽·*]\s+).*esc to interrupt', line.strip(), re.IGNORECASE)
        for line in data.get('lines', []))


def classify(data):
    """Return the current issue or None from a term snapshot plus client and optional status."""
    client, lines = data['client'].lower(), data.get('lines', [])
    login = hcom_login_issue(data) or detect_screen_login(lines, client, data.get('claude_reply', ''))
    if login:
        return QuotaIssue('login', login)
    if client == 'claude' and claude_quota_menu(data):
        return QuotaIssue('usage-limit', 'Claude quota menu')
    issue = hcom_quota_issue(data) or detect_screen_quota(
        lines, client, data.get('claude_notice'), data.get('input_text'))
    if issue:
        return issue
    if client == 'claude' and data.get('claude_login'):
        return QuotaIssue('login', data['claude_login'])
    return None


if __name__ == '__main__':
    issue = classify(json.load(sys.stdin))
    print(json.dumps(issue._asdict() if issue else None))
