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
import json
import os
from pathlib import Path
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


def target(folder, env=None, make=True):
    """(workspace or None, project folder, notes). None keeps the caller's workspace. With
    make=False a workspace still to be created comes back with workspace_id None."""
    env = os.environ if env is None else env
    notes = []
    if env.get('HCOM_WORKSPACE') == 'current':
        return None, None, ['staying in the current workspace (HCOM_WORKSPACE=current)']
    if not inside_herdr(env):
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
    kept['HERDR_WORKSPACE_ID'] = workspace_id
    return kept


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


def pane_workspace(pane):
    """The workspace Herdr has the pane in, or None when it cannot tell."""
    try:
        return herdr(os.environ, 'pane', 'get', pane)['pane']['workspace_id']
    except (Unreadable, KeyError, TypeError):
        return None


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
    lead.add_argument('--skip-permissions', action='store_true',
                      help="default: the client's own approval setting")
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
    if args.skip_permissions:
        extra.append('--yolo' if args.client == 'codex' else '--dangerously-skip-permissions')
    prompt = '\n' + args.prompt if args.prompt.startswith('-') else args.prompt
    command = ['hcom', '1', args.client, '--tag', args.tag, '--dir', str(args.folder.resolve()),
               '--go', *(['--name', args.name] if args.name else []), '--hcom-prompt', prompt, *extra]
    return launch(command, tool='antigravity' if args.client == 'agy' else args.client,
                  tag=args.tag, event_id=lambda: None, start_watch=lambda after: None)


if __name__ == '__main__':
    sys.exit(main())
