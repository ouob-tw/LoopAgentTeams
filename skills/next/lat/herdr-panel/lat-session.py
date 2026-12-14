"""Board dependencies retained from the original lat-session.py."""
import importlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import sys
from lat_decision_status import read_decision_action
from _lat_common import reports_directory, shared_lat_dir
SKILL_DIR = Path(__file__).resolve().parents[1]
SESSION_ENV = dict(codex='CODEX_THREAD_ID', claude='CLAUDE_CODE_SESSION_ID')
PREAUTH_SCRIPT = Path(__file__).parent / 'lat-preauth.py'
UNATTENDED_SCRIPT = Path(__file__).parent / 'lat-unattended.py'
QUESTION_TAGS = ('DECIDE:', 'HELP:')
DUTY_LIMIT = 40
QUESTION_HEADING = re.compile(r'^❓ \*\*([A-Za-z0-9_.-]+) r([0-9]+)\*\*', re.MULTILINE)


def panel_module(name='bindings'):
    """Load only the panel capability needed by this hook path."""
    directory = SKILL_DIR / 'herdr-panel'
    if str(directory) not in sys.path:
        sys.path.insert(0, str(directory))
    return importlib.import_module(name)


def session_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value):
        raise ValueError('A valid client session ID is required; do not infer a session ID')
    return value


def workspace_root(cwd):
    for path in (cwd, *cwd.parents):
        if (path / '.git').exists():
            return path
    raise ValueError('A Git worktree is required')


def read_json(path):
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError('Expected a JSON object')
    return value


def unattended_module():
    spec = importlib.util.spec_from_file_location('lat_unattended', UNATTENDED_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def duty_path(sid):
    return reports_directory() / f'{sid}.duty.json'


def duty_command(record):
    return shlex.join([
        'uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()), 'duty',
        '--client', record['client'], '--workspace', record['workspace'],
        '--text', f'<{DUTY_LIMIT} 字以內：這個主控負責做什麼>',
        '--expected', '<做完後使用者會看到什麼>',
    ])


def duty_reminder(decisions, question_id):
    """One line on the current duty for a confirmation question, or None unless the caller is
    an active controller. Never raises."""
    try:
        text = (Path(decisions) / f'{question_id}.md').read_text(encoding='utf-8')
        advisor = next((line.split(':', 1)[1].lower().split() for line in text.splitlines()
                        if re.match(r'^- advisor:', line, re.IGNORECASE)), [])
        if advisor[:2] not in (['exempt', 'ticket-confirmation'], ['exempt', 'spec-confirmation']):
            return None
        workspace = Path(decisions).resolve().parent.parent
        for client, variable in SESSION_ENV.items():
            value = os.environ.get(variable)
            if not value:
                continue
            try:
                record = read_json(Path(decisions).parent / 'sessions'
                                   / f'{session_id(value)}.json')
            except (OSError, ValueError):
                continue
            if (Path(str(record.get('workspace'))).resolve() == workspace and all(
                    record.get(key) == expected for key, expected in dict(
                        client=client, session_id=value, role='orchestrator',
                        status='active').items())):
                break
        else:
            return None
        try:
            duty = read_json(duty_path(record['session_id'])).get('text')
        except (OSError, ValueError):
            duty = None
        duty = ' '.join(duty.split()) if isinstance(duty, str) else None
        current = f'目前職責：{duty}' if duty else '目前沒有職責紀錄'
        return (f'{current}。任務改變就覆蓋職責，寫一句涵蓋本輪所有任務：'
                f'{duty_command(record)}')
    except Exception:
        return None


def question_tag(message):
    """The question tag (DECIDE, or the retired HELP) that starts the last nonblank line, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    return next((tag[:-1] for tag in QUESTION_TAGS if lines and lines[-1].startswith(tag)), None)


def tag_line_questions(message):
    """`(ID, N)` for each `<ID> r<N>` after the last line's question tag, in order, once each."""
    last = [line for line in message.splitlines() if line.strip()][-1]
    return list(dict.fromkeys(re.findall(
        r'(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)[ \t]+r([0-9]+)(?![A-Za-z0-9_])',
        last.split(':', 1)[1])))


def tag_line_identifiers(message):
    """`<ID> r<N>` written after the last line's question tag."""
    return set(tag_line_questions(message))


def question_identifiers(message):
    """`❓ **<ID> r<N>**` headings plus `<ID> r<N>` on the last line's tag."""
    return set(QUESTION_HEADING.findall(message)) | tag_line_identifiers(message)


def read_questions(path):
    return panel_module('questions').parse_questions(
        path.read_text(encoding='utf-8')) if path.exists() else []


def announced_questions(record):
    """Question IDs and revisions this session already asked in a reported DECIDE or old HELP.

    An unreadable report log counts as nothing asked; the report write warns about it.
    """
    announced = set()
    try:
        lines = reports_path(record).read_bytes().splitlines()
    except OSError:
        return announced
    for line in lines:
        try:
            item = json.loads(line)
        except (ValueError, UnicodeDecodeError):
            continue
        if (isinstance(item, dict) and item.get('tag') in ('DECIDE', 'HELP')
                and isinstance(item.get('message'), str) and question_tag(item['message'])):
            announced |= question_identifiers(item['message'])
    return announced


def preauth_module():
    spec = importlib.util.spec_from_file_location('lat_preauth', PREAUTH_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def question_sent(session_id, questions_paths, identifier):
    """Whether a question already reached the user, in any revision.

    It did when it is in one of the controller's own question files or their archives,
    or when a DECIDE or old HELP this session reported named it.
    """
    archive = panel_module('questions')._archive_path
    for questions_path in questions_paths:
        for path in (Path(questions_path), archive(questions_path)):
            if any(question['id'] == identifier for question in read_questions(path)):
                return True
    return any(name == identifier
               for name, _ in announced_questions(dict(session_id=session_id)))


def question_preauth(decision_path, *, workspace, session_id, questions_paths):
    """`(verdict, check line, sent, action)` rechecked under the current settings, or None when
    the record has no `- action:` line. An earlier `- preauth:` line is never read."""
    found = read_decision_action(decision_path)
    if found is None:
        return None
    action, branch, commit = found
    module = preauth_module()
    result = module.evaluate(action, branch=branch, commit=commit, workspace=workspace,
                             session=session_id)
    sent = question_sent(session_id, questions_paths, Path(decision_path).stem)
    return result['verdict'], module.verdict_line(result), sent, action


def reports_path(record):
    return reports_directory() / f'{record["session_id"]}.jsonl'
