"""LAT 2 controller. Session actions: activate, deactivate, hook, install."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time

CLIENTS = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID'}
EVENTS = {'SessionStart': '^(compact|resume)$', 'Stop': None, 'UserPromptSubmit': None,
          'PreToolUse': 'Bash', 'PostToolUse': 'Write|Edit|MultiEdit|apply_patch'}
LEGACY = Path.home() / '.agents/skills/lat/scripts/lat-session.py'


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write((json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode())
    os.replace(tmp.name, path)


def session_path(client, sid):
    if not isinstance(sid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', sid):
        raise ValueError(f'Provide a valid session ID via {CLIENTS[client]} or hook payload')
    root = os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'
    return Path(root) / 'lat2/sessions' / f'{client}-{sid}.json'


def session(args):
    if args.action == 'install':
        return install(args)
    if args.action == 'hook':
        return hook(args.client)
    sid = os.environ.get(CLIENTS[args.client])
    path = session_path(args.client, sid)
    if args.action == 'activate':
        write(path, dict(version=2, client=args.client, session_id=sid, status='active',
                         workspace=str(args.workspace.resolve(strict=True))))
    else:
        path.unlink(missing_ok=True)
    print(path)


def hook(client):
    raw = sys.stdin.buffer.read()
    payload = json.loads(raw)
    sid = payload.get('session_id')
    path = session_path(client, sid)
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        record = {}
    if (record.get('version'), record.get('client'), record.get('session_id'),
            record.get('status')) != (2, client, sid, 'active'):
        return subprocess.run([sys.executable, LEGACY, 'hook', '--client', client],
                              input=raw).returncode
    if payload.get('hook_event_name') == 'Stop':
        reason = stop_reason(payload.get('last_assistant_message'), record)
        if reason:
            print(json.dumps(dict(decision='block', reason=reason), ensure_ascii=False))


def stop_reason(message, record):
    lines = message.rstrip().splitlines() if isinstance(message, str) else []
    tag, separator, summary = lines[-1].partition(':') if lines else ('', '', '')
    if not separator or tag not in ('DONE', 'DECIDE', 'NO REPLY'):
        return 'End the last nonblank line with a labeled report (DONE:, DECIDE: or NO REPLY:).'
    state = Path(record['workspace']) / '.lat/v2'
    if tag == 'DECIDE':
        return check_questions(state, record['session_id'], summary)
    if tag == 'NO REPLY':
        return check_wait(state, record)


def check_questions(state, sid, summary):
    for item in re.split(r'[,，、]', summary):
        pair = re.fullmatch(r'([A-Za-z0-9_.-]+)[ \t]+(r[0-9]+)', item.strip())
        if not pair:
            return 'List every pending ID with its revision, e.g. DECIDE: D1 r1, D2 r2.'
        identifier, revision = pair.groups()
        path = state / 'decisions' / f'{identifier}.md'
        try:
            header = path.read_text().split('\n## ', 1)[0]
        except FileNotFoundError:
            header = ''
        fields = dict(re.findall(r'^- (status|session|version): (.+)$', header, re.M))
        if fields != dict(status='pending', session=sid, version=revision):
            return f'Check {identifier} {revision} against this session’s pending records in {path.parent}.'


def check_wait(state, record):
    path = state / 'watch/waits' / f"{record['client']}-{record['session_id']}.json"
    try:
        wait = json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        wait = None
    if isinstance(wait, dict) and wait.get('active') is True:
        kind, due = wait.get('kind'), wait.get('due_at')
        if kind == 'alarm' and isinstance(due, (int, float)) and due > time.time():
            return
        if kind in ('agent', 'decision') and isinstance(wait.get('target'), str) and wait['target'].strip():
            return
    return 'Declare an active agent or decision wait or a future alarm before NO REPLY:.'


def lat_handler(handler):
    if handler.get('type') != 'command':
        return False
    try:
        words = shlex.split(handler.get('command', ''))
    except ValueError:
        return False
    if len(words) < 6 or words[:4] != ['uv', 'run', '--no-project', 'python']:
        return False
    name, action = Path(words[4]).name, words[5:]
    if action[-2:] in (['--client', 'claude'], ['--client', 'codex']):
        action = action[:-2]
    return (name in ('lat-session.py', 'codex-lat-session.py') and action == ['hook']
            or name == 'lat.py' and action == ['session', 'hook'])


def install(args):
    if not LEGACY.is_file():
        raise ValueError(f'Install legacy LAT at {LEGACY} before enabling the router')
    path = (args.codex_home / 'hooks.json' if args.client == 'codex'
            else args.claude_settings).expanduser()
    original = path.read_bytes() if path.exists() else None
    config = json.loads(original) if original is not None else {}
    hooks = config.setdefault('hooks', {})
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()),
                          'session', 'hook', '--client', args.client])
    for event, matcher in EVENTS.items():
        groups = hooks.setdefault(event, [])
        owned = [(g, h) for g in groups for h in g['hooks'] if lat_handler(h)]
        if len(owned) > 1:
            raise ValueError(f'Remove duplicate LAT handlers from {event} in {path} and retry')
        if owned:
            group, handler = owned[0]
            if group.get('matcher') != matcher:
                raise ValueError(f'Check the LAT matcher for {event} in {path} and retry')
            handler['command'] = command
        else:
            group = dict(hooks=[dict(type='command', command=command)])
            if matcher:
                group['matcher'] = matcher
            groups.append(group)
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError(f'{path} changed during setup. Inspect it and retry')
    if original is None or config != json.loads(original):
        write(path, config)
    print(f'Check the router in /hooks after restarting {args.client}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    groups = parser.add_subparsers(required=True)
    actions = groups.add_parser('session', help='Manage the controller and hooks').add_subparsers(
        dest='action', required=True)
    start = actions.add_parser('activate', help='Enable LAT 2 for the current client session')
    start.add_argument('--workspace', type=Path, default=Path.cwd())
    actions.add_parser('deactivate', help='Remove this activation and restore legacy routing')
    actions.add_parser('hook', help='Route a client hook payload from stdin')
    setup = actions.add_parser('install', help='Replace legacy hook commands with the router')
    setup.add_argument('--codex-home', type=Path, default=os.environ.get('CODEX_HOME', '~/.codex'))
    setup.add_argument('--claude-settings', type=Path, default='~/.claude/settings.json')
    for action in actions.choices.values():
        action.add_argument('--client', choices=CLIENTS, default='codex')
    try:
        return session(parser.parse_args())
    except (ValueError, OSError) as error:
        parser.error(str(error))


if __name__ == '__main__':
    sys.exit(main())
