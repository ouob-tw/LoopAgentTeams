"""Choose the Herdr workspace of the project an agent works on.

    workspace.py ensure DIR     print the workspace id for DIR, creating the workspace if needed
    workspace.py lead DIR --client claude --prompt TEXT   open a lead agent there

The order: the user's mapping, a workspace named like the project folder, a workspace where
the project's panes are at least half (and at least two), else a new one named like the
folder. The mapping is $XDG_CONFIG_HOME/hcom-spawn/workspaces.json (default ~/.config), an
object of project folder path or name to workspace label or id. HCOM_WORKSPACE=current keeps
the agent in the current workspace. A failed read of Herdr never stops a launch.
"""
import argparse
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

PREFIX = 'hcom-spawn: '
TERMINAL = ['--terminal', 'herdr', '--no-run-here']
KEPT = {'HERDR_SOCKET_PATH', 'HERDR_CONFIG_PATH'}  # how Herdr is reached, as the board keeps it


class Unreadable(Exception):
    pass


def say(text):
    print(PREFIX + text, file=sys.stderr, flush=True)


def inside_herdr(env):
    return env.get('HERDR_ENV') == '1' or bool(env.get('HERDR_WORKSPACE_ID'))


def git_root(folder, cache):
    """The main project of the Git work tree holding folder (a worktree counts as its main
    project), or None outside Git."""
    if folder not in cache:
        cache[folder] = None
        done = subprocess.run(['git', '-C', str(folder), 'rev-parse', '--path-format=absolute',
                               '--git-common-dir', '--show-toplevel'],
                              capture_output=True, text=True, timeout=10)
        found = done.stdout.splitlines()
        if found:
            common = Path(found[0])
            if common.name == '.git':
                cache[folder] = common.parent
            elif len(found) > 1:  # a submodule
                cache[folder] = Path(found[1])
    return cache[folder]


def project_of(folder, env, cache):
    """(project folder, None), or (None, why the agent stays where its caller is)."""
    folder = Path(folder).expanduser().resolve()
    if not folder.is_dir():
        return None, f'{folder} is not a folder'
    root = git_root(folder, cache)
    if root:
        return root, None
    if folder == Path(env.get('HOME') or Path.home()).resolve():
        return None, f'{folder} is the home folder'
    temporary = {Path('/tmp').resolve(), Path(env.get('TMPDIR') or tempfile.gettempdir()).resolve()}
    if any(folder.is_relative_to(place) for place in temporary):
        return None, f'{folder} is a temporary folder'
    return folder, None


def herdr(env, *args):
    """The result object of one herdr command."""
    try:
        done = subprocess.run(['herdr', *args], capture_output=True, text=True, timeout=10, env=env)
        if done.returncode:
            raise Unreadable((done.stderr or done.stdout).strip()[:200])
        result = json.loads(done.stdout)['result']
        if not isinstance(result, dict):
            raise Unreadable('unexpected output')
        return result
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        raise Unreadable(f'{type(error).__name__}: {error}'[:200]) from error


def listing(env, kind):
    items = herdr(env, kind, 'list').get(kind + 's')
    keys = ('workspace_id', 'number', 'label') if kind == 'workspace' else ('workspace_id',)
    if not isinstance(items, list) or not all(
            isinstance(item, dict) and all(key in item for key in keys) for item in items):
        raise Unreadable(f'unexpected {kind} list')
    return sorted(items, key=lambda item: item.get('number', 0))


def mapped(root, env, notes):
    """The workspace label or id the user set for this project, or None."""
    config = Path(env.get('XDG_CONFIG_HOME') or Path(env.get('HOME') or Path.home()) / '.config')
    file = config / 'hcom-spawn/workspaces.json'
    try:
        table = json.loads(file.read_text())
        by_path = {str(Path(key).expanduser()): value for key, value in table.items() if '/' in key}
        by_name = {key.casefold(): value for key, value in table.items() if '/' not in key}
        value = by_path.get(str(root)) or by_name.get(root.name.casefold())
        return None if value is None else str(value)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError) as error:
        notes.append(f'{file} could not be read ({error}); ignoring the mapping')
        return None


def pick(root, env, cache, notes):
    """The workspace of this project that exists now, or None."""
    spaces = listing(env, 'workspace')
    wanted = mapped(root, env, notes)
    if wanted:
        for space in spaces:
            if wanted == space['workspace_id'] or wanted.casefold() == space['label'].casefold():
                return space
        notes.append(f'the mapped workspace {wanted!r} of {root.name} does not exist; '
                     'choosing as if it were not set')
    for space in spaces:
        if space['label'].casefold() == root.name.casefold():
            return space
    total, ours = {}, {}
    for pane in listing(env, 'pane'):
        space = pane['workspace_id']
        total[space] = total.get(space, 0) + 1
        folder = pane.get('foreground_cwd') or pane.get('cwd')
        if folder and Path(folder).is_dir():
            project = git_root(Path(folder), cache) or Path(folder).resolve()
            ours[space] = ours.get(space, 0) + (project == root)
    best = [space for space in spaces
            if (count := ours.get(space['workspace_id'], 0)) >= 2
            and count * 2 >= total[space['workspace_id']]]
    return max(best, key=lambda space: ours[space['workspace_id']], default=None)


def create(root, env):
    made = herdr(env, 'workspace', 'create', '--cwd', str(root), '--label', root.name,
                 '--no-focus').get('workspace')
    if not isinstance(made, dict) or not made.get('workspace_id'):
        raise Unreadable('unexpected workspace create output')
    return {'label': root.name, **made}


def target(folder, env=None, make=True, *, connected=False):
    """(workspace or None, project folder, notes). None keeps the caller's workspace. With
    make=False a workspace still to be created comes back with workspace_id None."""
    env = os.environ if env is None else env
    notes = []
    if env.get('HCOM_WORKSPACE') == 'current':
        return None, None, ['staying in the current workspace (HCOM_WORKSPACE=current)']
    if not connected and not inside_herdr(env):
        return None, None, ['not inside Herdr; launching as before']
    cache = {}
    try:
        root, why = project_of(folder, env, cache)
        if root is None:
            return None, None, [f'{why}; staying in the current workspace']
        space = pick(root, env, cache, notes)
        if space is None and not make:
            space = {'workspace_id': None, 'label': root.name}
        elif space is None:
            # One at a time: whoever waited here finds the workspace the first one made.
            state = Path(env.get('XDG_STATE_HOME')
                         or Path(env.get('HOME') or Path.home()) / '.local/state') / 'hcom-spawn'
            state.mkdir(parents=True, exist_ok=True)
            with open(state / 'workspace.lock', 'w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                space = pick(root, env, cache, []) or create(root, env)
        return space, root, notes
    except Exception as error:  # whatever Herdr, Git or the mapping hold, the agent still starts
        return None, None, [*notes, f'Herdr workspaces could not be read ({error}); '
                                    'launching as before']


def placed_env(env, workspace_id):
    """env for hcom: the Herdr tab opens in this workspace, with no identity of the caller's pane."""
    kept = {name: value for name, value in env.items()
            if (not name.startswith('HERDR_') or name in KEPT) and name != 'HCOM_REUSE_PANE'}
    if workspace_id:
        kept['HERDR_WORKSPACE_ID'] = workspace_id
    return kept


def resume_env(env):
    """Keep the saved HCOM tag from being overridden by the caller's environment."""
    child = dict(os.environ if env is None else env)
    child.pop('HCOM_TAG', None)
    return child


def option(command, name):
    for index, word in enumerate(command):
        if word == name and index + 1 < len(command):
            return command[index + 1]
        if word.startswith(name + '='):
            return word[len(name) + 1:]
    return None


def place(command, folder=None):
    """(command, environment, workspace or None) for `hcom 1 <client> ...` or `hcom r <target> ...`."""
    if option(command, '--terminal') or '--headless' in command:
        return command, None, None  # the caller chose where it goes
    space, _, notes = target(folder or option(command, '--dir') or os.getcwd())
    for note in notes:
        say(note)
    if not space:
        return command, None, None
    say(f"opening in Herdr workspace {space['label']} ({space['workspace_id']})")
    return ([*command[:3], *TERMINAL, *command[3:]], placed_env(os.environ, space['workspace_id']),
            space)


def former_place(session, client, name, tag=None):
    """Snapshot the old workspace and custom tab name before HCOM opens another tab."""
    if not session:
        return None, None, None
    old = {}
    board_client = 'agy' if client == 'antigravity' else client
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    board = Path(os.environ.get('LAT_BOARD_STATE_DIR') or state / 'lat/board')
    try:
        entries = json.loads((board / 'seen-agents.json').read_text(encoding='utf-8'))
        old = next((entry for entry in entries['agents']
                    if isinstance(entry, dict) and entry.get('sessionId') == session
                    and entry.get('client') in (None, client, board_client)), {})
    except (OSError, ValueError, KeyError, TypeError):
        pass
    where, workspace_label, label = old.get('workspace'), old.get('workspaceLabel'), old.get('tab')
    agent_name = old.get('hcomName')
    try:
        env = os.environ
        agents = herdr(env, 'agent', 'list')['agents']
        matches = [agent for agent in agents if agent.get('agent') in (client, board_client)
                   and (agent.get('agent_session') or {}).get('value') == session]
        if len(matches) == 1:
            live = matches[0]
            where = live['workspace_id']
            workspace_label = None  # A live pane supplies a current workspace ID.
            tabs = herdr(env, 'tab', 'list', '--workspace', where)['tabs']
            label = next((tab['label'] for tab in tabs if tab.get('tab_id') == live['tab_id']), label)
    except (Unreadable, AttributeError, KeyError, TypeError, ValueError):
        pass
    where = where if isinstance(where, str) and where.strip() else None
    workspace_label = workspace_label if isinstance(workspace_label, str) and workspace_label.strip() else None
    label = label if isinstance(label, str) and label.strip() and '\x00' not in label else None
    if label and label in (name, f'{tag}-{name}' if tag else None, agent_name):
        label = ''  # Known default label, so the new tab should keep its own default.
    return where, workspace_label, label


def fallback_terminal(env, caller):
    """Read the effective terminal hint HCOM prints for the current environment."""
    terminal = env.get('HCOM_TERMINAL')
    if terminal and terminal not in ('default', 'custom', 'print') and re.fullmatch(r'[\w.-]+', terminal):
        return terminal
    args = ('--name', caller) if caller else ()
    try:
        output = subprocess.check_output(['hcom', 'status', *args], text=True, timeout=5,
                                         stderr=subprocess.DEVNULL, env=env)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    match = re.search(r'^terminal:\s+(?:default \((?:auto|fallback): ([\w.-]+)\)|([\w.-]+) ✓)$',
                      output, re.M)
    if match:
        terminal = match[1] or match[2]
        if terminal not in ('none', 'unknown', 'default'):
            return terminal
    return None


def resume_place(command, folder, former, former_label, *, bound=None, name=None):
    """Prefer the caller's workspace, then the former one, then the project."""
    env = os.environ
    try:
        spaces = listing(env, 'workspace')
    except (Unreadable, TypeError) as error:
        terminal = fallback_terminal(env, option(command, '--name'))
        name = name or command[2]
        where = (f'opening in {terminal}' if terminal else
                 f'resume destination is unknown; check `hcom list {name} -v` or `hcom term {name}`')
        say(f'Herdr could not be reached ({error}); {where}')
        return command, None, None, None
    explicit = env.get('HCOM_WORKSPACE') == 'current'
    wanted = env.get('HERDR_WORKSPACE_ID') if explicit else former
    space = next((space for space in spaces if space['workspace_id'] == wanted), None)
    if not explicit and former_label and (space is None or space['label'] != former_label):
        matches = [item for item in spaces if item['label'] == former_label]
        if matches:
            space = matches[0] if len(matches) == 1 else None
    # A legacy LAT binding only overrides project placement while its workspace is open.
    move_to = (bound if not explicit and not (former or former_label)
               and any(item['workspace_id'] == bound for item in spaces) else None)
    if explicit and wanted and space is None:
        say(f'the requested Herdr workspace {wanted} was not found; using the current workspace')
    if not explicit and space is None and not move_to:
        if former:
            say(f'the former Herdr workspace {former} was not found; choosing by project')
        space, _, notes = target(folder or os.getcwd(), connected=True)
        for note in notes:
            say(note)
    if space:
        say(f"opening in Herdr workspace {space['label']} ({space['workspace_id']})")
    else:
        say('opening in the current Herdr workspace')
    return ([*command[:3], *TERMINAL, *command[3:]],
            placed_env(env, space['workspace_id'] if space else None), space, move_to)


def restore_tab(label, pane, env, *, tab=None):
    if label is None:
        say('previous tab name is unknown; keeping the new tab name')
    elif label:
        try:
            if tab is None and pane:
                tab = herdr(env, 'pane', 'get', pane)['pane']['tab_id']
            if not tab:
                raise Unreadable('the new Herdr tab could not be identified')
            herdr(env, 'tab', 'rename', tab, label)
        except (Unreadable, KeyError, TypeError, ValueError) as error:
            say(f'could not restore tab name {label!r} ({error})')


def move_pane(pane, wanted, env):
    return herdr(env, 'pane', 'move', pane, '--new-tab', '--workspace', wanted,
                 '--no-focus')['move_result']


def restore_workspace(pane, wanted, env):
    """Move the verified resume pane if HCOM opened it in the focused workspace."""
    try:
        if not pane:
            raise Unreadable('the new pane could not be verified')
        current = herdr(env, 'pane', 'get', pane)['pane']
        if current['workspace_id'] == wanted:
            return pane
        result = move_pane(pane, wanted, env)
        moved = result['pane']
        if result['previous_pane_id'] != pane or moved['workspace_id'] != wanted:
            raise Unreadable('Herdr did not confirm the move of the new pane')
        return moved['pane_id']
    except (Unreadable, KeyError, TypeError, ValueError) as error:
        say(f'could not restore workspace {wanted} ({error})')
        return pane


def pane_workspace(pane):
    """The workspace Herdr has the pane in, or None when it cannot tell."""
    try:
        return herdr(os.environ, 'pane', 'get', pane)['pane']['workspace_id']
    except (Unreadable, KeyError, TypeError):
        return None


def permission_flags(tool):
    """What starts this client with its approvals off; nothing for agy without host-guard."""
    from routing import PERMISSION
    if tool == 'antigravity':
        # Loaded here: spawn-guard.py imports this module.
        spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('spawn-guard.py'))
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        if not guard.agy_guarded():
            say(f'launching agy with approvals on: {guard.AGY_UNGUARDED}')
            return []
    return [PERMISSION[tool]]


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('ensure', help='print the workspace id, creating the workspace if needed'
                   ).add_argument('folder')
    lead = sub.add_parser('lead', help="open a lead agent in the project's workspace")
    lead.add_argument('folder', type=Path)
    lead.add_argument('--client', required=True, choices=('claude', 'codex', 'agy'))
    lead.add_argument('--prompt', required=True, help='the first message')
    lead.add_argument('--name', help='your own hcom name, when you are an agent')
    lead.add_argument('--tag', default='lead')
    lead.add_argument('--model', help="default: the client's own")
    approvals = lead.add_mutually_exclusive_group()
    approvals.add_argument('--ask-approvals', action='store_true',
                           help='keep the client asking for approval (default: approvals off; '
                                'agy only while its hooks run host-guard)')
    approvals.add_argument('--skip-permissions', action='store_true', help=argparse.SUPPRESS)  # the default now
    args = parser.parse_args()
    if args.action == 'ensure':
        space, _, notes = target(args.folder)
        for note in notes:
            say(note)
        print(space['workspace_id'] if space else os.environ.get('HERDR_WORKSPACE_ID', ''))
        return 0
    if not args.folder.is_dir():
        parser.error(f'{args.folder} is not a folder')
    from launch import launch
    extra = ['--model', args.model] if args.model else []
    tool = 'antigravity' if args.client == 'agy' else args.client
    if not args.ask_approvals:
        extra += permission_flags(tool)
    prompt = '\n' + args.prompt if args.prompt.startswith('-') else args.prompt
    command = ['hcom', '1', args.client, '--tag', args.tag, '--dir', str(args.folder.resolve()),
               '--go', *(['--name', args.name] if args.name else []), '--hcom-prompt', prompt, *extra]
    return launch(command, tool=tool, tag=args.tag, event_id=lambda: None, start_watch=lambda after: None)


if __name__ == '__main__':
    sys.exit(main())
