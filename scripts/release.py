"""Release the board, the host's skills and the host files together from one commit (#1039).

publish   the remote production branch's tip: host files, skills, then the board
rollback  an earlier released commit; with the source switch off it takes back the board only
status    what each of the three parts runs now, and the rollback target

Run it from the main checkout as the command of `lat.py preauth do --action deploy-prod`. It
builds from temporary worktrees, so the checkout's branch and files are not touched.

The host files are the programs the host runs directly (docs/lat-board.md lists them). They live
in one fixed folder, <data>/lat/release/current, which only this script replaces.

Settings (environment):
  LAT_RELEASE_DIR      release folder (default: $XDG_DATA_HOME/lat/release)
  LAT_RELEASE_INSTALL  package install run in the new folder's board/
                       (default: bun install --frozen-lockfile)
  LAT_RELEASE_RESTART  run after the host files change (default: try-restart of
                       lat-agent-restore.service)
  LAT_DEPLOY_*         passed to board/scripts/deploy.sh
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / 'skills/local/lat/scripts'))
import lat_preauth  # noqa: E402

PARTS = ('host', 'skills', 'board')
NAMES = {'host': 'host files', 'skills': 'host skills', 'board': 'board'}


class Failed(Exception):
    pass


def release_dir():
    data = os.environ.get('XDG_DATA_HOME') or str(Path.home() / '.local/share')
    return Path(os.environ.get('LAT_RELEASE_DIR') or Path(data) / 'lat/release')


def git(top, *args):
    result = subprocess.run(['git', *args], cwd=top, capture_output=True, text=True)
    if result.returncode:
        raise Failed(f'git {args[0]} failed: {result.stderr.strip()}')
    return result.stdout.strip()


def run(command, **options):
    result = subprocess.run(command, **options)
    if result.returncode:
        raise Failed(f'exit status {result.returncode} from: {command}')


def read(path):
    try:
        return path.read_text().strip() or None
    except FileNotFoundError:
        return None


def versions(top):
    """{part: the commit it runs, or what is known of it}."""
    folder = release_dir()
    return {'board': read(top / 'board/build/release-commit') or 'unknown (built before releases)',
            'skills': read(folder / 'skills-commit') or 'unknown (not installed by a release)',
            'host': read(folder / 'current/COMMIT') or 'not released (the host runs the main checkout)'}


def report(top):
    for part, version in versions(top).items():
        print(f'{NAMES[part]}: {version}')


def releases():
    try:
        lines = (release_dir() / 'releases.jsonl').read_text().splitlines()
    except FileNotFoundError:
        return []
    return [json.loads(line) for line in lines]


def production_commits(top):
    """Commits released to production, oldest first: the deploy history, then this script's."""
    try:
        history = lat_preauth.read_deploy_history(top)
    except FileNotFoundError:
        history = []
    deployed = [entry for entry in history
                if entry.get('action') == 'deploy-prod' and lat_preauth.full_success(entry)]
    return [entry['commit'] for entry in [*deployed, *releases()] if entry.get('commit')]


def rollback_target(top):
    """The latest release older than what the board runs now, or None."""
    done = production_commits(top)
    now = read(top / 'board/build/release-commit') or (done[-1] if done else None)
    return next((commit for commit in reversed(done) if now and commit != now
                 and lat_preauth.is_ancestor(top, commit, now)), None)


@contextmanager
def clean_worktree(top, commit):
    folder = Path(tempfile.mkdtemp(prefix='lat-release-'))
    try:
        git(top, 'worktree', 'add', '--detach', str(folder / 'tree'), commit)
        yield folder / 'tree'
    finally:
        subprocess.run(['git', 'worktree', 'remove', '--force', str(folder / 'tree')], cwd=top,
                       capture_output=True)
        shutil.rmtree(folder, ignore_errors=True)


def publish_host(top, commit):
    """Export the commit into a new folder, then swap it in as `current`. A real folder, not a
    link: the programs resolve their own path, which must stay the fixed one."""
    folder = release_dir()
    folder.mkdir(parents=True, exist_ok=True)
    new, current, previous = folder / 'next', folder / 'current', folder / 'previous'
    shutil.rmtree(new, ignore_errors=True)
    new.mkdir()
    archive = subprocess.run(['git', 'archive', '--format=tar', commit], cwd=top,
                             capture_output=True, check=True)
    subprocess.run(['tar', '-x', '-C', str(new)], input=archive.stdout, check=True)
    # lat-quota runs the board's source, which needs the commit's own packages.
    run(os.environ.get('LAT_RELEASE_INSTALL') or 'bun install --frozen-lockfile', shell=True,
        cwd=new / 'board')
    (new / 'COMMIT').write_text(commit + '\n')
    shutil.rmtree(previous, ignore_errors=True)
    if current.exists():
        current.rename(previous)
    new.rename(current)
    run(os.environ.get('LAT_RELEASE_RESTART')
        or 'systemctl --user try-restart lat-agent-restore.service', shell=True)


def publish_skills(top, commit, released):
    """Install every skill of the commit with this checkout's installer. A commit released
    before is installed without asking for its suite records again."""
    spec = importlib.util.spec_from_file_location('install_skills', REPO / 'scripts/install-skills.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    marker = release_dir() / 'skills-commit'
    marker.parent.mkdir(parents=True, exist_ok=True)
    before = read(marker) or 'unknown'
    with clean_worktree(top, commit) as tree:
        installer.ROOT = tree
        gate = installer.load_gate()
        folders = gate.skill_folders(tree)
        names = sorted(folders)
        marker.write_text(f'partly installed: was {before}, installing {commit}\n')
        if released:
            code = installer.install(git(tree, 'rev-parse', 'HEAD^{tree}'), names,
                                     [folders[name] for name in names])
        else:
            code = installer.main([])
    if code:
        raise Failed(f'the skill installer ended with status {code}')
    marker.write_text(commit + '\n')


def publish_board(top, commit):
    run(['bash', str(REPO / 'board/scripts/deploy.sh')],
        env=dict(os.environ, LAT_DEPLOY_COMMIT=commit,
                 LAT_DEPLOY_BOARD_DIR=str(top / 'board')))


def release(top, commit, parts, released):
    """Publish the parts in order and stop at the first failure, saying what each runs."""
    steps = {'host': lambda: publish_host(top, commit),
             'skills': lambda: publish_skills(top, commit, released),
             'board': lambda: publish_board(top, commit)}
    for part in parts:
        sys.stdout.flush()
        try:
            steps[part]()
        except (Failed, OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
            print(f'release of {commit[:12]} failed at the {NAMES[part]}: {error}')
            report(top)
            return 1
    if tuple(parts) == PARTS:
        folder = release_dir()
        with (folder / 'releases.jsonl').open('a') as log:
            log.write(json.dumps(dict(commit=commit, at=datetime.now(timezone.utc).isoformat())) + '\n')
    print(f'released {commit[:12]}: ' + ', '.join(NAMES[part] for part in parts))
    report(top)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('action', choices=['publish', 'rollback', 'status'])
    parser.add_argument('--commit', help='publish: default the remote production tip; rollback: required')
    parser.add_argument('--workspace', default='.', help='the main checkout (default: here)')
    args = parser.parse_args(argv)
    try:
        top = Path(git(args.workspace, 'rev-parse', '--show-toplevel'))
        source = lat_preauth.release_source(top)
        if args.action == 'status':
            report(top)
            print(f'source switch: {"on" if source else "off"}')
            print(f'rollback target: {rollback_target(top) or "none"}')
            return 0
        if args.action == 'publish' and not source:
            raise Failed('the source switch (release_flow.production_source) is off; deploy the '
                         'board with board/scripts/deploy.sh and skills with scripts/install-skills.py')
        if args.action == 'rollback' and not args.commit:
            raise Failed(f'give --commit; the last earlier release is {rollback_target(top) or "none"}')
        released = None
        if source:
            gate, flow, remote = source
            released = gate.remote_tip(top, remote, flow['production'])
        commit = git(top, 'rev-parse', '--verify', f'{args.commit or released}^{{commit}}')
        if args.action == 'publish':
            if commit != released:
                raise Failed(f'{commit[:12]} is not the tip of the remote production branch')
            return release(top, commit, PARTS, released=False)
        if not source:
            return release(top, commit, ('board',), released=False)
        if not lat_preauth.is_ancestor(top, commit, released) or not any(
                lat_preauth.same_commit(done, commit) for done in production_commits(top)):
            raise Failed(f'{commit[:12]} was not released from the production branch before')
        return release(top, commit, PARTS, released=True)
    except (Failed, OSError, RuntimeError, ValueError) as error:
        print(f'release: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
