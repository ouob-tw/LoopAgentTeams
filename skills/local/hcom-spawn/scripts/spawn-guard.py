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
from hcom_events import event_rows
from routing import ROUTES, check_reason, client, route, settings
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
AGY_UNGUARDED = ('agy has no working host-guard hook in ~/.gemini/config/hooks.json, so it must '
                 'keep asking for approval: leave out --dangerously-skip-permissions, or install '
                 'the hooks first (host-guard skill, scripts/agy-hook.py install).')
UNREADABLE = re.compile(r'\bhcom\s+(\d+\s+)?(claude|codex|agy|antigravity)\b')
SPAWNER = re.compile(r'^[A-Za-z0-9_-]+$')
LOOPS = {'for', 'while', 'until', 'select'}


def examples():
    """A launch that passes, per client, with the models in use now."""
    models = settings().table['models']
    start = '--tag <name>-<topic> --go --name <name> '
    return {
        'claude': f'hcom 1 claude {start}--model {models["opus"]} --effort medium --dangerously-skip-permissions',
        'codex': (f'hcom 1 codex {start}--model {models["qa-sol"]} '
                  "-c 'model_reasoning_effort=\"medium\"' --yolo"),
        'antigravity': f'hcom 1 agy {start}--dangerously-skip-permissions',
    }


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
    found = {'verb': verb, 'dir': workspace.option(rest, '--dir'), 'session': None, 'unsure': None}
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
        return next(event_rows(out), {})['data']['snapshot']['directory']
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
        return None


PLAIN_CD = re.compile(r'\s*cd[ \t]+("[^"$`\\]*"|\'[^\']*\'|[^\s;&|<>()$`"\']+)[ \t]*(&&|;|\n)')
ASSIGNMENT = re.compile(r'[A-Za-z_]\w*=')


def plain_launch(command, cwd):
    """(folder, the `cd` text, unset names, variables, words after `hcom`) when the whole command
    is one `hcom` call, at most after one `cd` and `env -u NAME` / VAR=value prefixes, all of it
    literal; else None. $HCOM_INSTANCE_NAME counts as literal: it is this agent's own name."""
    me = os.environ.get('HCOM_INSTANCE_NAME', '')
    if SPAWNER.match(me):
        command = re.sub(r'"\$HCOM_INSTANCE_NAME"|(?<=\s)\$HCOM_INSTANCE_NAME(?=\s|$)', me, command)
    command, changed = command.replace('\\\n', ' ').strip(), ''
    if found := PLAIN_CD.match(command):
        changed, folder = f'cd {found[1]} && ', shlex.split(found[1])[0]
        cwd, command = os.path.join(cwd, os.path.expanduser(folder)), command[found.end():].strip()
    if re.search(r'[$`]|\S#', command) or len(shell.commands(command)) != 1:
        return None
    lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    words = list(lexer)
    if any(word and set(word) <= set('();<>|&') for word in words):
        return None
    unset, variables = [], {}
    if words[:1] == ['env']:
        words = words[1:]
        while words[:1] == ['-u'] and len(words) > 1:
            unset.append(words[1])
            words = words[2:]
    while words and ASSIGNMENT.match(words[0]):
        name, value = words.pop(0).split('=', 1)
        variables[name] = value
    if words[:1] != ['hcom']:
        return None
    return cwd, changed, unset, variables, words[1:]


def not_checked(reason):
    return (f"{workspace.PREFIX}workspace not checked ({reason}); spawn.py and `workspace.py lead` "
            "open in the project's workspace by themselves")


def wrong_workspace(command, cwd, said, again=False):
    """The refusal of a launch that would open in another project's workspace, or None. Only one
    plain `hcom` launch is judged; anything else that opens an agent passes with one line.
    Lines for the user are added to said."""
    if (not text_launches(command, opening)
            or re.search(r'HERDR_WORKSPACE_ID="\$\(uv run [^)]*workspace\.py ensure ', command)):
        return None  # nothing opens, or this is the command this check printed
    parsed = plain_launch(command, cwd)
    if not parsed:
        if workspace.inside_herdr(os.environ):
            said.append(not_checked('not one plain hcom command'))
        return None
    start, (cwd, changed, unset, variables, args) = cwd, parsed
    env = {name: value for name, value in os.environ.items() if name not in unset}
    env.update(variables)
    one = opening(args)
    if not one or env.get('HCOM_WORKSPACE') == 'current' or not workspace.inside_herdr(env):
        return None
    folder = os.path.join(cwd, os.path.expanduser(one['dir'])) if one['dir'] else None
    # hcom goes back to the session's folder for `r` only; `f` runs in the caller's or --dir.
    if not one['unsure'] and not folder and one['verb'] == 'r':
        folder = session_folder(one['session'])
        if not folder:
            one['unsure'] = "the session's folder is not known"
    if one['unsure']:
        said.append(not_checked(one['unsure']))
        return None
    space, root, notes = workspace.target(folder or cwd, env, make=False)
    # Why the agent stays put (home, temporary folder) needs no telling; what went wrong does.
    said += [workspace.PREFIX + note for note in notes
             if not note.endswith('staying in the current workspace')]
    current = env.get('HERDR_WORKSPACE_ID')
    if not space or (current and space['workspace_id'] == current):
        return None
    ensure = shlex.join(['uv', 'run', '--no-project', 'python', str(HERE / 'workspace.py'),
                         'ensure', str(root)])
    where = space['workspace_id'] or f'"$({ensure})"'
    kept = [f'{name}={shlex.quote(value)}' for name, value in variables.items()
            if name not in ('HERDR_WORKSPACE_ID', 'HCOM_TERMINAL')]
    at = verb_at(args, OPENERS) + 1
    if one['session']:  # `hcom r` and `hcom f` take their target before any option
        at = args.index(one['session'], at) + 1
    if folder and one['dir']:  # quoting would keep a `~` from being read, so print the folder itself
        full = str(Path(folder).resolve())
        for index in reversed(range(len(args))):
            if args[index].startswith('--dir='):
                args[index:index + 1] = ['--dir', full]
            elif index and args[index - 1] == '--dir':
                args[index] = full
    dropped = dict.fromkeys(['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_ENV', *unset])
    terminal = [] if workspace.option(args, '--terminal') else workspace.TERMINAL
    fixed = changed + ' '.join(
        ['env', *(f'-u {shlex.quote(name)}' for name in dropped), f'HERDR_WORKSPACE_ID={where}', *kept,
         shlex.join(['hcom', *args[:at], *terminal, *args[at:]])])
    if not again and wrong_workspace(fixed, start, [], True):
        said.append(not_checked('no command to run instead could be written'))
        return None
    return (f"Blocked: this agent works on {root}, whose Herdr workspace is {space['label']}"
            f"{'' if space['workspace_id'] else ' (not created yet)'}, but it would open in "
            f'{current or "another one"}. To keep it in the current workspace, prefix the hcom '
            f'command with HCOM_WORKSPACE=current. Run this instead:\n{fixed}')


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
        return int(next(event_rows(out), {})['id'])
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
                  'command, e.g.:\n  ' + '\n  '.join(examples().values()), file=sys.stderr)
            return 2
        return 0
    problems = [(launch, missing(launch)) for launch in found]
    problems = [(launch, gaps) for launch, gaps in problems if gaps]
    if problems:
        lines = [f'Blocked: this `hcom {launch["client"]}` launch is missing '
                 f'{", ".join(gaps)}. Write it like:\n  {examples()[launch["client"]]}'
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
    said = []
    try:
        text = shlex.join(map(str, command)) if isinstance(command, list) else str(command)
        refusal = wrong_workspace(text, payload.get('cwd') or os.getcwd(), said)
        if not workspace.inside_herdr(os.environ) and text_launches(text, opening):
            said.append(f'{workspace.PREFIX}not inside Herdr; launching as before')
    except Exception as error:  # the workspace choice never keeps an agent from starting
        refusal = None
        said.append(not_checked(error))
    if refusal:
        print('\n'.join([*said, refusal]), file=sys.stderr)
        return 2
    if said:  # stderr of a passing hook is shown to nobody; this field is
        print(json.dumps({'systemMessage': '\n'.join(said)}))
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
