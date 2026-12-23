#!/usr/bin/env python3
"""PreToolUse hook: refuse `hcom N claude|codex` launches without permission, model and
effort flags, and `hcom N agy` launches whose permission flag does not fit agy's hooks;
for launches it lets through, start spawn-watch.py in the background."""
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from routing import ROUTES, check_reason, client, route
_spec = importlib.util.spec_from_file_location('block_broadcast', HERE / 'block-broadcast.py')
shell = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(shell)
import workspace

# Words hcom takes for a client -> the tool name it records.
CLIENTS = {'claude': 'claude', 'codex': 'codex', 'agy': 'antigravity',
           'antigravity': 'antigravity'}
HCOM_VALUE_OPTIONS = {'--tag', '--terminal', '--dir', '--hcom-prompt', '--hcom-system-prompt',
                      '--device', '--name'}
# Every word after `hcom` that opens an agent in a terminal: the clients, resume and fork.
OPENERS = set(CLIENTS) | {'gemini', 'opencode', 'kilo', 'pi', 'omp', 'hermes', 'cursor', 'kimi',
                          'copilot', 'qoder', 'grok', 'r', 'f'}
EXAMPLES = {
    'claude': ('hcom 1 claude --tag <name>-<topic> --go --name <name> '
               '--model claude-opus-5-6 --effort medium --dangerously-skip-permissions'),
    'codex': ('hcom 1 codex --tag <name>-<topic> --go --name <name> '
              "--model gpt-6.1-sol -c 'model_reasoning_effort=\"medium\"' --yolo"),
    'antigravity': ('hcom 1 agy --tag <name>-<topic> --go --name <name> '
                    '--dangerously-skip-permissions'),
}
AGY_UNGUARDED = ('agy has no working host-guard hook in ~/.gemini/config/hooks.json, so it must '
                 'keep asking for approval: leave out --dangerously-skip-permissions, or install '
                 'the hooks first (host-guard skill, scripts/agy-hook.py install).')
UNREADABLE = re.compile(r'\bhcom\s+(\d+\s+)?(claude|codex|agy|antigravity)\b')
SPAWNER = re.compile(r'^[A-Za-z0-9_-]+$')
LOOPS = {'for', 'while', 'until', 'select'}


def option_value(words, index, names):
    """Value of `--opt value` or `--opt=value` at index, or None when words[index] is not one.

    A following word that is itself an option is not taken as the value: the value is ''.
    """
    word = words[index]
    for name in names:
        if word == name:
            value = words[index + 1] if index + 1 < len(words) else ''
            return '' if value.startswith('-') else value
        if word.startswith(name + '=') and name.startswith('--'):
            return word[len(name) + 1:]
    return None


def read_launch(client, args):
    """What the launch arguments set: permission flag, model, effort, plus hcom's --name,
    --tag and --go.

    None when the arguments ask for help instead of launching.
    """
    found = {'client': client, 'permission': False, 'model': '', 'effort': '', 'name': '',
             'tag': '', 'go': False}
    index = 0
    while index < len(args):
        word = args[index]
        if word in ('--help', '-h'):
            return None
        for option in ('name', 'tag'):
            value = option_value(args, index, ['--' + option])
            if value is not None:
                found[option] = value
        found['go'] |= word == '--go'
        if word.split('=', 1)[0] in HCOM_VALUE_OPTIONS:
            index += 1 if '=' in word else 2
            continue
        model = option_value(args, index, ['--model', '-m'] if client == 'codex' else ['--model'])
        if model is not None:
            found['model'] = model
        if client != 'codex':
            found['permission'] |= word == '--dangerously-skip-permissions' or (
                client == 'antigravity'  # agy also takes one dash, and =true
                and bool(re.match(r'--?dangerously-skip-permissions(=|$)', word)))
            effort = option_value(args, index, ['--effort'])
            if effort is not None:
                found['effort'] = effort
        else:
            found['permission'] |= word in ('--yolo', '--dangerously-bypass-approvals-and-sandbox')
            config = option_value(args, index, ['-c', '--config'])
            if config is not None and config.startswith('model_reasoning_effort='):
                found['effort'] = config.split('=', 1)[1].strip('"\'')
        index += 1
    return found


def agy_guarded():
    """True when agy's own hooks run host-guard before shell commands.

    agy is started with its approvals off only then: host-guard is what still stops a
    dangerous command. The hook must be enabled, cover run_command, and run host-guard.py
    through agy-hook.py, with both files there (a missing one lets everything pass).
    """
    try:
        hooks = json.loads((Path.home() / '.gemini/config/hooks.json').read_text())
        return any(_runs_host_guard(group) for hook in hooks.values()
                   if isinstance(hook, dict) and hook.get('enabled') is not False
                   for group in hook.get('PreToolUse') or [])
    except (OSError, ValueError, AttributeError, TypeError, re.error):
        return False


def _runs_host_guard(group):
    matcher = group.get('matcher') or ''
    if matcher not in ('', '*') and not re.search(matcher, 'run_command'):
        return False
    for handler in group.get('hooks') or []:
        words = shlex.split(handler.get('command') or '')
        scripts = [Path(word) for word in words if word.endswith('.py')]
        if ({'agy-hook.py', 'host-guard.py'} <= {script.name for script in scripts}
                and all(script.is_file() for script in scripts)):
            return True
    return False


def missing(launch):
    if launch['client'] == 'antigravity':  # model and effort may stay agy's own defaults
        need = [('--dangerously-skip-permissions', launch['permission'] or not agy_guarded())]
    elif launch['client'] == 'claude':
        need = [('--dangerously-skip-permissions', launch['permission']),
                ('--model <id>', launch['model']), ('--effort <level>', launch['effort'])]
    else:
        need = [('--yolo', launch['permission']), ('--model <id>', launch['model']),
                ('-c \'model_reasoning_effort="<level>"\'', launch['effort'])]
    return [flag for flag, present in need if not present]


def hcom_launch(args):
    """Launch arguments when args (the words after `hcom`) start a new claude, codex or agy agent.

    hcom accepts global options before the count and client (`hcom --name x 1 claude`).
    Reading left to right, an option takes the next word as its value when it is a known
    hcom value option, or when that word is not an option, count or client; the first word
    left over must be the client, optionally after a count. Options before the client count
    as launch arguments too.
    """
    index = verb_at(args, CLIENTS)
    return None if index is None else read_launch(CLIENTS[args[index]], args[:index] + args[index + 1:])


def verb_at(args, verbs):
    index = 0
    while index < len(args):
        word, following = args[index], args[index + 1:index + 2]
        if word in verbs:
            return index
        if word.isdigit() and following and following[0] in verbs:
            index += 1
        elif word.startswith('-'):
            takes_value = '=' not in word and (word in HCOM_VALUE_OPTIONS or (
                following and not following[0].startswith('-')
                and not following[0].isdigit() and following[0] not in verbs))
            index += 2 if takes_value else 1
        else:
            return None
    return None


def opening(args):
    """What a `hcom` call that opens an agent says about where it goes, or None."""
    index = verb_at(args, OPENERS)
    if index is None:
        return None
    verb, rest = args[index], args[:index] + args[index + 1:]
    if '--go' not in rest or {'--help', '-h'} & set(rest):
        return None
    if workspace.option(rest, '--terminal') not in (None, 'herdr'):
        return None  # the caller chose where it goes
    found = {'dir': workspace.option(rest, '--dir'), 'session': None, 'unsure': None}
    if verb in ('r', 'f'):
        found['session'] = next((word for word in args[index + 1:] if not word.startswith('-')), '')
    if ({'--headless', '--run-here'} & set(rest)
            or (verb == 'claude' and {'-p', '--print'} & set(rest))):
        found['unsure'] = 'it opens no new tab'
    elif workspace.option(rest, '--device') or ':' in (found['session'] or ''):
        found['unsure'] = 'it runs on another device'
    return found


def starts_loop(words):
    """True when a simple command opens a for/while/until/select loop."""
    return next((word for word in words if word not in shell.KEYWORDS - LOOPS), '') in LOOPS


def text_launches(text, parse=hcom_launch):
    """Launches in shell text; each is marked `repeat` when the text has a loop, since one
    launch command may then start several batches."""
    found, loop = [], False
    for words in shell.commands(text):
        loop |= starts_loop(words)
        found += launches(words, parse)
    for launch in found:
        launch['repeat'] |= loop
    return found


def launches(words, parse=hcom_launch):
    """Launches in one simple command; behind a wrapper or `bash -c`, look inside it too."""
    original = words
    words = shell.executable(words)
    if words[0].rsplit('/', 1)[-1] not in shell.WRAPPERS | shell.SHELLS | {'hcom'}:
        return []
    found, shell_seen, xargs = [], False, False
    for index, word in enumerate(words):
        name = word.rsplit('/', 1)[-1]
        following = words[index + 1:]
        xargs |= name == 'xargs'
        if name == 'hcom':
            launch = parse(following)
            if launch:
                launch['repeat'] = xargs
                launch['policy'] = dict(w.split('=', 1) for w in original[:-len(following)-1]
                                        if w.startswith('HCOM_') and '=' in w)
            return found + ([launch] if launch else [])
        shell_seen = shell_seen or name in shell.SHELLS
        shell_flag = (shell_seen and word.startswith('-') and not word.startswith('--')
                      and 'c' in word)
        if following and (shell_flag or word in ('-S', '--split-string')):
            found += text_launches(following[0], parse)
    return found


def openings(text, cwd):
    """Each agent-opening call in shell text with the folder and the variables it would run
    with, following one `cd` or `pushd` and any `export` before it. `unsure` says why the
    folder cannot be known from this text."""
    found, exported, moves, lost = [], {}, 0, None
    subshell = re.search(r'(^|[;&|\n])\s*\(', text)
    for words in shell.commands(text):
        if words[0] in ('cd', 'pushd', 'popd'):
            moves += 1
            where = words[1] if len(words) > 1 else ''
            if words[0] == 'popd' or where in ('', '-') or '$' in where or moves > 1 or subshell:
                lost = 'the folder changes in a way this check does not follow'
            else:
                cwd = os.path.join(cwd, os.path.expanduser(where))
        elif words[0] == 'export':
            exported.update(word.split('=', 1) for word in words[1:] if '=' in word)
        else:
            nested = not any(word.rsplit('/', 1)[-1] == 'hcom' for word in words)
            inline = dict(word.split('=', 1) for word in words
                          if word.startswith(('HCOM_', 'HERDR_')) and '=' in word)
            for one in launches(words, opening):
                unsure = 'it runs inside another shell' if nested else one['unsure'] or lost
                found.append({**one, 'unsure': unsure, 'cwd': cwd, 'env': {**exported, **inline}})
    return found


def session_folder(target):
    """The folder hcom has for a running or stopped agent or session, or None."""
    if not re.fullmatch(r'[A-Za-z0-9_-]+', target or ''):
        return None
    lookup = (f"(instance = '{target}' OR json_extract(data, '$.snapshot.tag') || '-' || "
              f"instance = '{target}' OR json_extract(data, '$.snapshot.session_id') = '{target}')")
    try:
        listed = subprocess.run(['hcom', 'list', '--json'], capture_output=True, text=True, timeout=10)
        for row in json.loads(listed.stdout):
            if target in (row.get('name'), row.get('session_id')) and row.get('directory'):
                return row['directory']
        out = subprocess.run(['hcom', 'events', '--sql', lookup, '--type', 'life', '--full',
                              '--last', '1'], capture_output=True, text=True, timeout=10).stdout
        return json.loads(out.strip().splitlines()[-1])['data']['snapshot']['directory']
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
        return None


def not_checked(reason):
    workspace.say(f"workspace not checked ({reason}); spawn.py and `workspace.py lead` open in "
                  "the project's workspace by themselves")


def wrong_workspace(command, cwd):
    """The refusal of a launch that would open in another project's workspace, or None. Only
    what is certain is refused: the folder, the workspace it belongs to and the one it would
    open in. Anything else passes with one line."""
    checked, unsure = [], None
    for one in openings(command, cwd):
        env = {**os.environ, **one['env']}
        current = env.get('HERDR_WORKSPACE_ID')
        if (env.get('HCOM_WORKSPACE') == 'current' or not workspace.inside_herdr(env)
                or 'workspace.py ensure' in str(current)):  # the command this check printed
            continue
        if one['unsure']:
            unsure = one['unsure']
            continue
        folder = os.path.join(one['cwd'], os.path.expanduser(one['dir'])) if one['dir'] else None
        if not folder and one['session'] is not None:
            folder = session_folder(one['session'])
            if not folder:
                unsure = "the session's folder is not known"
                continue
        space, root, notes = workspace.target(folder or one['cwd'], env, make=False)
        for note in notes:
            workspace.say(note)
        if space:
            checked.append((one, space, root, current))
    wrong = [item for item in checked if not item[3] or item[1]['workspace_id'] != item[3]]
    if wrong and len({root for _, _, root, _ in checked}) > 1:
        unsure, wrong = 'launches for several projects in one command', []
    if unsure:
        not_checked(unsure)
    if not wrong:
        return None
    one, space, root, current = wrong[0]
    ensure = shlex.join(['uv', 'run', '--no-project', 'python', str(HERE / 'workspace.py'),
                         'ensure', str(root)])
    where = space['workspace_id'] or f'"$({ensure})"'
    # The launch's own assignment would override the export. Heredoc text is left alone.
    head, heredoc, tail = command.partition('<<')
    if 'HERDR_WORKSPACE_ID' in one['env']:
        head = re.sub(r'\bHERDR_WORKSPACE_ID=("[^"]*"|\S*)[ \t]+(?=([A-Z_]+=\S*[ \t]+)*hcom\b)', '', head)
        if heredoc:
            tail = re.sub(r'\bHERDR_WORKSPACE_ID=\S*[ \t]+(?=([A-Z_]+=\S*[ \t]+)*hcom [^\n]*$)', '', tail)
    return (f"Blocked: this agent works on {root}, whose Herdr workspace is {space['label']}"
            f"{'' if space['workspace_id'] else ' (not created yet)'}, but it would open in "
            f'{current or "another one"}. To keep it in the current workspace, prefix the hcom '
            'command with HCOM_WORKSPACE=current. Run this instead:\n'
            f'export HERDR_WORKSPACE_ID={where} HCOM_TERMINAL=herdr; '
            f'unset HERDR_PANE_ID HERDR_TAB_ID HERDR_ENV\n{head}{heredoc}{tail}')


def allowed(launch):
    policy = launch['policy']
    task = policy.get('HCOM_TASK')
    vendor = policy.get('HCOM_VENDOR')
    model = launch['model']
    try:
        if task:
            check_reason(task, policy.get('HCOM_COMPLEX_REASON'))
        if launch['client'] == 'antigravity':
            return True  # no route uses agy; whoever starts it names its model
        client(model, launch['client'])
        if policy.get('HCOM_USER_MODEL') and not vendor:
            vendor = launch['client']
        names = [task] if task else (['qa'] if 'HCOM_QA' in policy else ROUTES)
        explicit = policy.get('HCOM_USER_MODEL') or (not vendor and policy.get('HCOM_SKILL_MODEL'))
        return any((model, launch['effort']) in route(
            name, vendor=vendor, model=policy.get('HCOM_USER_MODEL'),
            effort=launch['effort'] if explicit else None,
            skill_model=policy.get('HCOM_SKILL_MODEL'), cap=policy.get('HCOM_CAP', 'xhigh'),
            qa=policy.get('HCOM_QA'), unavailable=policy.get('HCOM_UNAVAILABLE') == '1')
            for name in names)
    except ValueError:
        return False


def latest_event_id():
    try:
        out = subprocess.run(['hcom', 'events', '--last', '1'], capture_output=True,
                             text=True, timeout=10).stdout
        return int(json.loads(out.strip().splitlines()[-1])['id'])
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
        return None


def start_watch(launch, after_id):
    spawner = launch['name'] or os.environ.get('HCOM_INSTANCE_NAME', '')
    if not spawner or after_id is None or not SPAWNER.match(spawner):
        return
    state = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'hcom-spawn'
    state.mkdir(parents=True, exist_ok=True)
    with open(state / 'watch.log', 'a') as log:
        subprocess.Popen(
            [sys.executable, str(HERE / 'spawn-watch.py'), '--spawner', spawner,
             '--tool', launch['client'], '--model', launch['model'],
             '--effort', launch['effort'], '--after-id', str(after_id)]
            + (['--tag', launch['tag']] if launch['tag'] else [])
            + (['--repeat'] if launch.get('repeat') else [])
            + ([] if launch['permission'] else ['--approvals-on']),
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)


def main():
    try:
        payload = json.load(sys.stdin)
        command = payload.get('tool_input', {}).get('command', '')
    except (ValueError, AttributeError):
        return 0
    try:
        if isinstance(command, list):
            found = launches([str(word) for word in command])
        else:
            found = text_launches(command) if isinstance(command, str) else []
    except Exception:  # unparseable text or a hook bug must not let a bad launch through
        text = ' '.join(map(str, command)) if isinstance(command, list) else str(command)
        if UNREADABLE.search(text):
            print('Blocked: could not read this hcom launch command. Rewrite it as a plain '
                  'command, e.g.:\n  ' + '\n  '.join(EXAMPLES.values()), file=sys.stderr)
            return 2
        return 0
    problems = [(launch, missing(launch)) for launch in found]
    problems = [(launch, gaps) for launch, gaps in problems if gaps]
    if problems:
        lines = [f'Blocked: this `hcom {launch["client"]}` launch is missing '
                 f'{", ".join(gaps)}. Write it like:\n  {EXAMPLES[launch["client"]]}'
                 for launch, gaps in problems]
        print('\n'.join(lines), file=sys.stderr)
        return 2
    if (any(launch['client'] == 'antigravity' and launch['permission'] for launch in found)
            and not agy_guarded()):
        print(f'Blocked: {AGY_UNGUARDED}', file=sys.stderr)
        return 2
    if any(not allowed(launch) for launch in found):
        print('Blocked: model, client or effort outside the route, or backend-complex without '
              'HCOM_COMPLEX_REASON=modules|interface|unknown-cause. Use spawn.py plan TASK '
              'or --model for a verified user override.', file=sys.stderr)
        return 2
    try:
        text = shlex.join(map(str, command)) if isinstance(command, list) else str(command)
        refusal = wrong_workspace(text, payload.get('cwd') or os.getcwd())
    except Exception as error:  # the workspace choice never keeps an agent from starting
        refusal = None
        workspace.say(f'workspace not checked: {error}')
    if refusal:
        print(refusal, file=sys.stderr)
        return 2
    started = [launch for launch in found if launch['go']]  # without --go hcom only previews
    if started:
        after_id = latest_event_id()
        for launch in started:
            try:
                start_watch(launch, after_id)
            except OSError as error:  # the launch itself is fine; only its check is lost
                print(f'hcom-spawn: background check not started: {error}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
