#!/usr/bin/env python3
"""Run this host's Claude-format hooks under Antigravity CLI (agy) and install them there.

`run SCRIPT [ARGS...]` reads agy's hook payload on stdin, hands SCRIPT the same event in the
Claude Code shape, and turns SCRIPT's answer (exit 2 with stderr, or JSON on stdout) into the
JSON agy expects. It always exits 0 and prints one JSON object, so agy never sees a crash.

  agy event                      Claude event      blocking answer agy gets
  PreToolUse                     PreToolUse        {"decision": "deny", "reason": ...}
  PostToolUse                    PostToolUse       the tool result with the hook's text appended
  Stop                           Stop              {"decision": "continue", "reason": ...}
  PreInvocation (invocationNum 0)  UserPromptSubmit  injected system message, or terminate
  SessionStart                   SessionStart      injected system message

Tool names: run_command and shell_exec become Bash; write_file, write_to_file and delete_file
Write; edit_file, replace_file_content and multi_replace_file_content Edit; read_file and
view_file Read; grep_search Grep; find_by_name and list_dir Glob; invoke_subagent Agent.

`install` / `uninstall` add or remove the hooks this host runs for Claude and Codex as named
hooks in ~/.gemini/config/hooks.json. Hooks it does not own (such as hcom-lifecycle) are kept
as they are, and the old file is backed up next to it before each write.
"""
import argparse
import copy
import datetime
import difflib
import json
import os
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).resolve()
SKILLS = SCRIPT.parents[2]

# ---------------------------------------------------------------- payload translation

SHELL = ('run_command', 'shell_exec')
WRITE = ('write_file', 'write_to_file', 'delete_file')
EDIT = ('edit_file', 'replace_file_content', 'multi_replace_file_content')
READ = ('read_file', 'view_file')
GREP = ('grep_search',)
GLOB = ('find_by_name', 'list_dir')
SUBAGENT = ('invoke_subagent',)
FILE_KEYS = ('Path', 'TargetFile', 'AbsolutePath', 'File', 'FilePath')
DIR_KEYS = ('SearchPath', 'SearchDirectory', 'DirectoryPath', 'Path')
TURN_ENDS = ('NO_TOOL_CALL', 'TERMINAL_STEP_TYPE', '')


def first(args, keys):
    return next((args[key] for key in keys if isinstance(args.get(key), str) and args[key]), '')


def absolute(path, cwd):
    if not path or os.path.isabs(path) or not cwd:
        return path
    return os.path.join(cwd, path)


def claude_tool(name, args, cwd):
    """(Claude tool name, tool_input, cwd) for an agy tool call."""
    args = args if isinstance(args, dict) else {}
    if name in SHELL:
        shell_cwd = args.get('Cwd') if isinstance(args.get('Cwd'), str) else ''
        return 'Bash', {'command': first(args, ('CommandLine', 'Command'))}, \
            (shell_cwd if os.path.isabs(shell_cwd) else cwd)
    if name in WRITE:
        return 'Write', {'file_path': absolute(first(args, FILE_KEYS), cwd),
                         'content': first(args, ('Content', 'CodeContent'))}, cwd
    if name in EDIT:
        return 'Edit', {'file_path': absolute(first(args, FILE_KEYS), cwd),
                        'old_string': first(args, ('Target', 'TargetContent')),
                        'new_string': first(args, ('Replacement', 'ReplacementContent'))}, cwd
    if name in READ:
        return 'Read', {'file_path': absolute(first(args, FILE_KEYS), cwd)}, cwd
    if name in GREP:
        return 'Grep', {'path': absolute(first(args, DIR_KEYS), cwd),
                        'pattern': first(args, ('Query', 'Pattern')), 'output_mode': 'content'}, cwd
    if name in GLOB:
        return 'Glob', {'path': absolute(first(args, DIR_KEYS), cwd),
                        'pattern': first(args, ('Pattern',)) or '*'}, cwd
    if name in SUBAGENT:
        return 'Agent', dict(args), cwd
    return name, dict(args), cwd


def last_turn(transcript):
    """(the model's last text reply to the latest prompt, that prompt's step) from one read of an agy
    transcript; ('', None) without them. An earlier turn's reply was judged when that turn ended."""
    try:
        with open(transcript, 'rb') as handle:
            size = handle.seek(0, os.SEEK_END)
            window = 1_000_000
            while True:
                handle.seek(max(0, size - window))
                lines = handle.read(min(window, size)).decode('utf-8', 'replace').splitlines()
                reply = ''
                for line in reversed(lines):
                    try:
                        step = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(step, dict):
                        continue
                    if step.get('type') == 'USER_INPUT':
                        return reply, step
                    if not reply and step.get('type') == 'PLANNER_RESPONSE' \
                            and isinstance(step.get('content'), str) and step['content'].strip():
                        reply = step['content']
                if window >= size:
                    return reply, None
                window *= 8
    except (OSError, TypeError, ValueError):
        return '', None


def claude_payload(agy):
    """The Claude Code hook payload for an agy one, or None when the event has no Claude match."""
    event = agy.get('hookEventName')
    cwd = agy.get('cwd') if isinstance(agy.get('cwd'), str) else ''
    base = {'session_id': agy.get('conversationId'), 'transcript_path': agy.get('transcriptPath'),
            'cwd': cwd}
    if event in ('PreToolUse', 'PostToolUse'):
        call = agy.get('toolCall') if isinstance(agy.get('toolCall'), dict) else {}
        name, tool_input, tool_cwd = claude_tool(call.get('name'), call.get('args'), cwd)
        payload = dict(base, hook_event_name=event, cwd=tool_cwd, tool_name=name,
                       tool_input=tool_input)
        if event == 'PostToolUse':
            payload['tool_response'] = {'output': agy.get('result', ''), 'error': agy.get('error', '')}
            if (top := agy.get('rootConversationId')) and top != base['session_id']:
                payload['agent_id'] = base['session_id']
        return payload
    if event == 'Stop':
        # Claude runs Stop hooks only when the model ends its turn, never on a cancel, an error
        # or a limit; asking agy to continue then would override the user's Esc.
        if agy.get('terminationReason', 'NO_TOOL_CALL') not in TURN_ENDS:
            return None
        reply, prompt = last_turn(agy.get('transcriptPath'))
        # agy_prompt is not Claude's: captcha-handoff.py needs the prompt this very reply answers.
        return dict(base, hook_event_name='Stop',
                    stop_hook_active=bool(agy.get('continuationActive')),
                    last_assistant_message=reply, agy_prompt=prompt)
    if event == 'PreInvocation':
        # Fires before every model call; only the first of a turn carries a new prompt.
        if agy.get('invocationNum', 0) != 0:
            return None
        return dict(base, hook_event_name='UserPromptSubmit', prompt=agy.get('lastUserInput', ''))
    if event == 'SessionStart':
        return dict(base, hook_event_name='SessionStart', source='startup')
    return None


# ---------------------------------------------------------------- answer translation

def parse_json(text):
    text = text.strip()
    for candidate in [text, *reversed(text.splitlines())]:
        try:
            value = json.loads(candidate)
        except ValueError:
            continue
        if isinstance(value, dict):
            return value
    return None


def system_steps(texts):
    return [{'systemMessage': {'systemMessage': text}} for text in texts]


def agy_output(agy, event, code, stdout, stderr):
    """The JSON agy expects for a Claude-format hook's exit code and output."""
    data = parse_json(stdout) or {}
    specific = data.get('hookSpecificOutput') if isinstance(data.get('hookSpecificOutput'), dict) else {}
    context = specific.get('additionalContext')
    context = context.strip() if isinstance(context, str) else ''
    blocked = code == 2 or data.get('decision') == 'block' or data.get('continue') is False
    reason = (stderr.strip() if code == 2 else '') or data.get('reason') or data.get('stopReason') or ''
    reason = reason.strip() if isinstance(reason, str) else ''
    if event == 'PreToolUse':
        decision = specific.get('permissionDecision')
        if decision in ('deny', 'ask'):
            text = specific.get('permissionDecisionReason') or reason
            return {'decision': decision, 'reason': text or 'Blocked by a hook.'}
        if blocked:
            return {'decision': 'deny', 'reason': reason or 'Blocked by a hook.'}
        return {'reason': context} if context else {}
    if event == 'PostToolUse':
        notes = [text for text in (reason if blocked else '', context) if text]
        if not notes:
            return {}
        result = agy.get('result') if isinstance(agy.get('result'), str) else ''
        return {'overwriteResult': '\n\n'.join([result, *notes] if result else notes)}
    if event == 'Stop':
        if blocked:
            return {'decision': 'continue', 'reason': reason or 'A stop hook asked to continue.'}
        return {'decision': 'allow'}
    if event == 'UserPromptSubmit':
        if blocked:
            return {'injectSteps': [{'errorMessage': {'userMessage': reason or 'Blocked by a hook.'}}],
                    'terminationBehavior': 'terminate'}
    if event in ('UserPromptSubmit', 'SessionStart'):
        # Claude adds a plain (non-JSON) stdout of these events to the context too.
        text = context or ('' if parse_json(stdout) else stdout.strip())
        return {'injectSteps': system_steps([text])} if text else {}
    return {}


def empty_output(event):
    return {'decision': 'allow'} if event == 'Stop' else {}


def cmd_run(argv):
    parser = argparse.ArgumentParser(prog='agy-hook.py run')
    parser.add_argument('--timeout', type=float, default=25)
    parser.add_argument('script')
    parser.add_argument('args', nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    args.script = os.path.abspath(args.script)  # the hook runs in the agent's cwd
    raw = sys.stdin.read()
    try:
        agy = json.loads(raw)
    except ValueError:
        agy = None
    if not isinstance(agy, dict):
        print('agy-hook: the payload is not a JSON object; letting it pass', file=sys.stderr)
        print('{}')
        return 0
    payload = claude_payload(agy)
    if payload is None:
        print(json.dumps(empty_output(agy.get('hookEventName'))))
        return 0
    event = payload['hook_event_name']
    cwd = payload.get('cwd')
    if not os.path.isfile(args.script):
        # Python exits 2 for a missing script, which would read as a block.
        print(f'agy-hook: {args.script} is missing; letting it pass', file=sys.stderr)
        print(json.dumps(empty_output(event)))
        return 0
    try:
        # Preserve the client's environment. Host-guard compares shell overrides against
        # the inherited HOME, HCOM_DIR and HERDR_* values.
        done = subprocess.run([sys.executable, args.script, *args.args], input=json.dumps(payload),
                              capture_output=True, text=True, timeout=args.timeout,
                              cwd=cwd if cwd and os.path.isdir(cwd) else None)
    except (OSError, subprocess.SubprocessError) as error:
        print(f'agy-hook: {args.script} did not run ({error}); letting it pass', file=sys.stderr)
        print(json.dumps(empty_output(event)))
        return 0
    if done.stderr and done.returncode != 2:
        sys.stderr.write(done.stderr)
    if done.returncode not in (0, 2):
        print(f'agy-hook: {args.script} exited {done.returncode}; letting it pass', file=sys.stderr)
        print(json.dumps(empty_output(event)))
        return 0
    output = agy_output(agy, event, done.returncode, done.stdout, done.stderr)
    print(json.dumps(output, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------- install

BASH = '^(run_command|shell_exec)$'
CHANGES = '^(write_file|write_to_file|delete_file|edit_file|replace_file_content|multi_replace_file_content)$'
FILES = ('^(run_command|shell_exec|read_file|view_file|write_file|write_to_file|delete_file|edit_file|'
         'replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir)$')
LAT_TOOLS = ('^(run_command|shell_exec|write_file|write_to_file|delete_file|edit_file|'
             'replace_file_content|multi_replace_file_content|invoke_subagent)$')
TOOL_EVENTS = ('PreToolUse', 'PostToolUse')
BACKUP_PREFIX = '.agy-hook-backup-'


def handler(script, args=(), timeout=30):
    """A hooks.json handler running script through this adapter."""
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), 'run',
                          '--timeout', str(timeout - 5), str(script), *args])
    return {'type': 'command', 'command': command, 'timeout': timeout}


def wanted_hooks(skills=SKILLS, home=None):
    """{hook name: hook spec}: what Claude and Codex run on this host, in agy's terms, and
    captcha-handoff, which only agy needs.

    Left out: board-ask (agy has no PermissionRequest and uses a different question tool) and
    herdr-agent-state (Herdr's own client integration, not part of this repo).
    """
    home = Path(home or Path.home())
    lat = handler(skills / 'lat/scripts/lat.py', ['session', 'hook', '--client', 'agy'], 120)
    lat_post = [(CHANGES, lat)]
    autostart = skills / 'lat/scripts/lat_autostart.py'
    if autostart.is_file():
        if question_tool := runpy.run_path(str(autostart)).get('QUESTION_TOOLS', {}).get('agy'):
            lat_post.append((f'^{question_tool}$', lat))
    hooks = {
        'block-broadcast': {'PreToolUse': [
            (BASH, handler(skills / 'hcom-spawn/scripts/block-broadcast.py'))]},
        'spawn-guard': {'PreToolUse': [
            (BASH, handler(skills / 'hcom-spawn/scripts/spawn-guard.py'))]},
        'suite-gate': {'PreToolUse': [
            (BASH, handler(skills / 'three-tier-testing/scripts/suite-gate.py', ['hook']))]},
        'host-guard': {'PreToolUse': [
            (FILES, handler(skills / 'host-guard/scripts/host-guard.py', ['hook']))]},
        'lat-session': {'PreInvocation': [lat], 'PreToolUse': [(LAT_TOOLS, lat)],
                        'PostToolUse': lat_post, 'Stop': [lat]},
        'block-start-ack': {'PreToolUse': [
            (BASH, handler(skills / 'hcom-spawn/scripts/block-start-ack.py'))]},
        'captcha-handoff': {'Stop': [handler(skills / 'hcom-spawn/scripts/captcha-handoff.py')]},
    }
    dockerignore = home / '.agents/hooks/dockerignore-env.py'
    if dockerignore.is_file():
        hooks['dockerignore-env'] = {
            'PreToolUse': [(BASH, handler(dockerignore))],
            'PostToolUse': [('^(run_command|shell_exec|write_file|write_to_file|edit_file|'
                             'replace_file_content|multi_replace_file_content)$', handler(dockerignore))]}
    specs = {}
    for name, events in hooks.items():
        spec = {}
        for event, entries in events.items():
            if event in TOOL_EVENTS:
                spec[event] = [{'matcher': matcher, 'hooks': [dict(h)]} for matcher, h in entries]
            else:
                spec[event] = [dict(h) for h in entries]
        specs[name] = spec
    return specs


def handlers(spec):
    """Every handler in a named hook spec."""
    found = []
    if not isinstance(spec, dict):
        return found
    for event, entries in spec.items():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if isinstance(entry, dict) and isinstance(entry.get('hooks'), list):
                found.extend(h for h in entry['hooks'] if isinstance(h, dict))
            elif isinstance(entry, dict):
                found.append(entry)
    return found


def is_ours(spec):
    """A named hook whose every handler runs some copy of this adapter."""
    found = handlers(spec)

    def ours(h):
        try:
            words = shlex.split(h.get('command', '')) if isinstance(h.get('command'), str) else []
        except ValueError:
            return False
        return any(os.path.basename(word) == SCRIPT.name for word in words) and 'run' in words
    return bool(found) and all(ours(h) for h in found)


def updated_config(config, action, wanted):
    if not isinstance(config, dict):
        raise ValueError('expected hooks.json to hold a JSON object')
    updated = copy.deepcopy(config)
    for name in wanted:
        if name in updated and not is_ours(updated[name]):
            raise ValueError(f'hooks.json already has a hook named {name!r} that this tool did not '
                             'write; rename or remove it and retry')
    for name in [n for n, spec in updated.items() if is_ours(spec)]:
        if action == 'uninstall' or name not in wanted:
            del updated[name]
    if action == 'install':
        for name, spec in wanted.items():
            enabled = updated.get(name, {}).get('enabled') if isinstance(updated.get(name), dict) else None
            updated[name] = {**({'enabled': enabled} if enabled is not None else {}), **spec}
    return updated


def cmd_configure(action, config_dir, preview):
    path = Path(config_dir).expanduser() / 'hooks.json'
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    config = json.loads(original) if original else {}
    updated = updated_config(config, action, wanted_hooks())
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
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError(f'{path} changed while it was being read; retry')
    if original is not None:
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        with tempfile.NamedTemporaryFile(prefix=f'{path.name}{BACKUP_PREFIX}{stamp}-',
                                         dir=path.parent, delete=False) as backup:
            backup.write(original)
        print(f'Backup: {backup.name}')
    with tempfile.NamedTemporaryFile('w', prefix=path.name + '.', dir=path.parent,
                                     delete=False) as tmp:
        tmp.write(after)
    if original is not None:
        shutil.copymode(path, tmp.name)
    os.replace(tmp.name, path)
    print(diff, end='')
    print(f'Updated {path}; start a new agy session to load the hooks')
    return 0


# ---------------------------------------------------------------- entry

def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ['run']:
        return cmd_run(argv[1:])
    parser = argparse.ArgumentParser(prog='agy-hook.py', description=__doc__.split('\n')[0])
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('run', help='run SCRIPT [ARGS...] as an agy hook; reads the payload on stdin')
    for action in ('install', 'uninstall'):
        config = sub.add_parser(action, help=f'{action} the hooks in agy\'s hooks.json')
        config.add_argument('--config-dir', default='~/.gemini/config',
                            help='folder holding hooks.json (default: ~/.gemini/config)')
        config.add_argument('--preview', action='store_true', help='show the diff, write nothing')
    args = parser.parse_args(argv)
    try:
        return cmd_configure(args.action, args.config_dir, args.preview)
    except (OSError, ValueError) as exc:
        print(f'agy-hook: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
