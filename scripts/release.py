"""Release the board, the host's skills and the host files together from one commit (#1039).

publish   the remote release branch's tip: host files, skills, then the board
rollback  an earlier released commit; with the source switch off it takes back the board only
status    what each of the three parts runs now, and the rollback target

The release branch is the one [branch_targets] in .lat/preauth.toml gives the production site, and
the release flow's production branch in a project without that table. When they differ, a publish
must contain the remote production branch, so it takes no hotfix back; the approved hotfix itself is
published by `preauth do --action deploy --hotfix`, which checks its approval. With the table, the
releases a rollback may name are the deploy history's full deploys to that site.

Run it from the main checkout as the command of `lat.py preauth do --action deploy` (deploy-prod
without the table). It builds from temporary worktrees, so the checkout's branch and files are not
touched.

Before anything changes, each installed skill is compared with what the last release or
install-host put there. One that differs stops the run until --keep-skill or --replace-skill
names it.

The host files are the programs the host runs directly (docs/lat-board.md lists them). The host reaches them
through one fixed link, <data>/lat/release/current, which only this script moves.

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
import fcntl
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
    skills = read(folder / 'skills-commit')
    if attempts := read(folder / 'skills-attempt'):
        skills = f'partly installed: was {skills or "unknown"}, installing {attempts.split()[-1]}'
    elif skills and (kept := read(folder / 'skills-kept')):
        skills = f'{skills}, except {kept} (kept as on the host)'
    return {'board': read(top / 'board/build/release-commit') or 'unknown (built before releases)',
            'skills': skills or 'unknown (not installed by a release)',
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


def release_settings(top):
    """(the branch production ships from or None, the release flow's production branch, remote, the
    production site's history or None in a project without [branch_targets])."""
    layers, problems, *_ = lat_preauth.load_layers(top)
    project = layers[0]
    table = lat_preauth.branch_targets(layers) is not None
    if problems and (table or project.problems and not project.data):
        raise Failed('; '.join(problems))
    _, flow, remote = lat_preauth.release_flow(top, 'HEAD')
    main = flow['production'] if flow else None
    branch, site = lat_preauth.release_branch(layers, main)
    if table and not site:
        raise Failed('[sites] names no single production site to release to')
    return branch, main, remote, lat_preauth.site_history(layers, site) if table else None


def production_commits(top, site):
    """Commits released to production, oldest first: the full deploys to `site`; without one, the
    deploy history's, then this script's."""
    if site:
        try:
            return lat_preauth.full_deploys(top, site)
        except FileNotFoundError:
            return []
    try:
        history = lat_preauth.read_deploy_history(top)
    except FileNotFoundError:
        history = []
    deployed = [entry for entry in history
                if entry.get('action') == 'deploy-prod' and lat_preauth.full_success(entry)]
    return [entry['commit'] for entry in [*deployed, *releases()] if entry.get('commit')]


def rollback_target(top, site, source):
    """The target of a rollback that has not finished; else the latest release that is not newer than
    the board's (a hotfix need not contain the one before it), and after a failed publish the last
    release that succeeded as a whole. None when there is none. With the source switch off only the
    board is released and taken back, so the other parts say nothing about it."""
    folder = release_dir()
    if source and (unfinished := read(folder / 'rollback-to')):
        return unfinished
    done = production_commits(top, site)
    now = read(top / 'board/build/release-commit') or (done[-1] if done else None)
    others = {read(folder / 'current/COMMIT'), read(folder / 'skills-commit')} - {None}
    # Parts at the last whole release beside another board: that one was deployed with the switch off.
    whole = {entry['commit'] for entry in releases()[-1:]}
    if source and done and (others - {now} and others != whole or read(folder / 'skills-attempt')):
        return done[-1]

    def older(commit):
        if lat_preauth.same_commit(commit, now) or lat_preauth.is_ancestor(top, now, commit):
            return False
        return lat_preauth.is_ancestor(top, commit, now) or site and lat_preauth.resolve_version(top, commit)
    return next((commit for commit in reversed(done) if now and older(commit)), None)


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
    """Export the commit into versions/<commit>, then point the `current` link at it in one
    rename: hooks of running agents read through it at any moment. The version it pointed at
    stays, as `previous`; older ones are removed."""
    folder = release_dir()
    versions_dir, current, previous = folder / 'versions', folder / 'current', folder / 'previous'
    versions_dir.mkdir(parents=True, exist_ok=True)
    target = versions_dir / commit
    live = current.resolve() if current.is_symlink() else None
    if live is None or live.name != commit:
        new = versions_dir / f'{commit}.new'
        shutil.rmtree(new, ignore_errors=True)
        new.mkdir()
        archive = subprocess.run(['git', 'archive', '--format=tar', commit], cwd=top,
                                 capture_output=True, check=True)
        subprocess.run(['tar', '-x', '-C', str(new)], input=archive.stdout, check=True)
        # lat-quota runs the board's source, which needs the commit's own packages.
        run(os.environ.get('LAT_RELEASE_INSTALL') or 'bun install --frozen-lockfile', shell=True,
            cwd=new / 'board')
        (new / 'COMMIT').write_text(commit + '\n')
        shutil.rmtree(target, ignore_errors=True)
        new.rename(target)
        point(current, commit)
        if live:
            point(previous, live.name)
    kept = {link.resolve().name for link in (current, previous) if link.is_symlink()}
    for version in versions_dir.iterdir():
        if version.name not in kept:
            shutil.rmtree(version)
    run(os.environ.get('LAT_RELEASE_RESTART')
        or 'systemctl --user try-restart lat-agent-restore.service', shell=True)


def point(link, commit):
    """Make `link` name versions/<commit>, replacing what it named in one step."""
    new = link.with_name(f'{link.name}.new')
    new.unlink(missing_ok=True)
    new.symlink_to(Path('versions') / commit)
    new.replace(link)


def installer_module():
    spec = importlib.util.spec_from_file_location('install_skills', REPO / 'scripts/install-skills.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    return installer


def last_install_host(top):
    """The commit of the last successful install-host of this repository, or None."""
    done = []
    for path in (lat_preauth.shared_lat_dir(top) / 'v2/preauth-records').glob('*.jsonl'):
        for line in path.read_text().splitlines():
            entry = json.loads(line)
            if (entry.get('action') == 'install-host' and entry.get('result') == 'succeeded'
                    and not entry.get('action_repo') and entry.get('commit')):
                done.append((entry.get('at', ''), entry['commit']))
    return max(done)[1] if done else None


def edited_skills(top, commit):
    """Skills of `commit` whose copy on the host is not the content of the last release (or
    install-host), of a release that stopped part way, or of `commit` itself: replacing one
    would lose a change no commit of ours installed."""
    installer = installer_module()
    gate = installer.load_gate()
    folder = release_dir()
    known = [commit, read(folder / 'skills-commit'),
             *(read(folder / 'skills-attempt') or '').split(), last_install_host(top)]
    contents = {}  # skill: the contents a release or install put there
    for ref in dict.fromkeys(filter(None, known)):
        folders = gate.skill_folders(top, ref)
        with tempfile.TemporaryDirectory(prefix='lat-release-') as snapshot:
            archive = subprocess.run(['git', 'archive', '--format=tar', ref, '--', *folders.values()],
                                     cwd=top, capture_output=True)
            if archive.returncode:
                raise Failed(f'cannot read the skills of {ref}: {archive.stderr.decode().strip()}')
            subprocess.run(['tar', '-x', '-C', snapshot], input=archive.stdout, check=True)
            for name, path in folders.items():
                contents.setdefault(name, []).append(installer.folder_files(Path(snapshot, path)))
    edited = []
    for name in sorted(gate.skill_folders(top, commit)):
        copies = [installer.folder_files(place / name) for place in installer.install_places()]
        if any(copy is not None and copy not in contents[name] for copy in copies):
            edited.append(name)
    return edited


def unnamed_edits(top, commit, keep, replace):
    """Raise for a changed skill that no flag decides."""
    if unnamed := sorted(set(edited_skills(top, commit)) - set(keep) - set(replace)):
        raise Failed('these installed skills differ from what the last release or install-host '
                     f'put there: {", ".join(unnamed)}. Ask the user, then give --keep-skill NAME '
                     'to leave one or --replace-skill NAME to overwrite it')


def publish_skills(top, commit, released, keep, replace):
    """Install the commit's skills, but those in `keep`, with this checkout's installer. A commit
    released before is installed without asking for its suite records again."""
    installer = installer_module()
    folder = release_dir()
    folder.mkdir(parents=True, exist_ok=True)
    with clean_worktree(top, commit) as tree:
        installer.ROOT = tree
        gate = installer.load_gate()
        folders = gate.skill_folders(tree)
        names = sorted(set(folders) - set(keep))
        if keep:
            print(f'kept as they are on the host: {", ".join(sorted(keep))}')
        # Again, right before writing: the host files took a while.
        unnamed_edits(top, commit, keep, replace)
        with (folder / 'skills-attempt').open('a') as attempts:
            attempts.write(commit + '\n')
        if not names:
            code = 0
        elif released:
            code = installer.install(git(tree, 'rev-parse', 'HEAD^{tree}'), names,
                                     [folders[name] for name in names])
        else:
            code = installer.main(['--skill', *names])
    if code:
        raise Failed(f'the skill installer ended with status {code}')
    (folder / 'skills-commit').write_text(commit + '\n')
    (folder / 'skills-kept').write_text(', '.join(sorted(keep)) + '\n')
    (folder / 'skills-attempt').unlink()


def publish_board(top, commit):
    run(['bash', str(REPO / 'board/scripts/deploy.sh')],
        env=dict(os.environ, LAT_DEPLOY_COMMIT=commit,
                 LAT_DEPLOY_BOARD_DIR=str(top / 'board')))


def check_running(top, part, commit):
    """Read back what the part runs before it is reported released."""
    folder = release_dir()
    path = {'host': folder / 'current/COMMIT', 'skills': folder / 'skills-commit',
            'board': top / 'board/build/release-commit'}[part]
    if read(path) != commit:
        raise Failed(f'{path} does not read {commit[:12]} after the step')


def release(top, commit, parts, released, keep=(), replace=()):
    """Publish the parts in order and stop at the first failure, saying what each runs."""
    steps = {'host': lambda: publish_host(top, commit),
             'skills': lambda: publish_skills(top, commit, released, keep, replace),
             'board': lambda: publish_board(top, commit)}
    rollback_to = release_dir() / 'rollback-to'
    if released:
        rollback_to.write_text(commit + '\n')
    elif tuple(parts) == PARTS:
        rollback_to.unlink(missing_ok=True)  # a publish replaces what was being rolled back
    for part in parts:
        sys.stdout.flush()
        try:
            steps[part]()
            check_running(top, part, commit)
        except (Failed, OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
            print(f'release of {commit[:12]} failed at the {NAMES[part]}: {error}')
            report(top)
            return 1
    if tuple(parts) == PARTS:
        rollback_to.unlink(missing_ok=True)
        folder = release_dir()
        with (folder / 'releases.jsonl').open('a') as log:
            log.write(json.dumps(dict(commit=commit, at=datetime.now(timezone.utc).isoformat())) + '\n')
    print(f'released {commit[:12]}: ' + ', '.join(NAMES[part] for part in parts))
    report(top)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('action', choices=['publish', 'rollback', 'status'])
    parser.add_argument('--commit', help='publish: default the remote release branch tip; rollback: required')
    parser.add_argument('--workspace', default='.', help='the main checkout (default: here)')
    for flag, what in (('--keep-skill', 'leave the host copy of a changed skill as it is'),
                       ('--replace-skill', 'overwrite the host copy of a changed skill')):
        parser.add_argument(flag, action='append', default=[], metavar='NAME', help=what)
    args = parser.parse_args(argv)
    # An agent shell often has no bun on PATH.
    os.environ['PATH'] = f'{os.environ.get("PATH", "")}{os.pathsep}{Path.home() / ".bun/bin"}'
    # Set by `lat.py preauth do`. Taken out, so only this script reports, after all parts.
    approved = os.environ.pop('LAT_RELEASE_COMMIT', None)
    proof = os.environ.pop('LAT_RELEASE_PROOF', None)
    hotfix = os.environ.pop('LAT_RELEASE_MODE', None) == 'hotfix' and bool(approved)
    try:
        top = Path(git(args.workspace, 'rev-parse', '--show-toplevel'))
        if linked := lat_preauth.linked_checkout_problems(top):
            raise Failed(f'{linked[0][1]}: {linked[0][2]}')
        source = lat_preauth.release_source(top)
        branch, main_branch, remote, site = release_settings(top)
        if args.action == 'status':
            report(top)
            print(f'source switch: {"on" if source else "off"}')
            if source:
                print(f'release branch: {branch or "none"}')
            print(f'rollback target: {rollback_target(top, site, source) or "none"}')
            return 0
        if args.action == 'publish' and not source:
            raise Failed('the source switch (release_flow.production_source) is off; deploy the '
                         'board with board/scripts/deploy.sh and skills with scripts/install-skills.py')
        if args.action == 'rollback' and not args.commit:
            raise Failed(f'give --commit; the last earlier release is '
                         f'{rollback_target(top, site, source) or "none"}')
        released = main_tip = None
        if source or site:
            if not branch and args.action == 'publish' and not hotfix:
                raise Failed(lat_preauth.NO_RELEASE_BRANCH)
            released = lat_preauth.exact_remote_tip(top, remote, branch) if branch else None
            main_tip = (released if branch == main_branch or not main_branch
                        else lat_preauth.exact_remote_tip(top, remote, main_branch))
            if not args.commit and not released:
                raise Failed(f'the remote has no `{branch}` branch to release from')
        commit = git(top, 'rev-parse', '--verify', f'{args.commit or released}^{{commit}}')
        rollback = args.action == 'rollback'
        if approved and commit != approved:
            raise Failed(f'{commit[:12]} is not {approved[:12]}, the commit this run was approved for')

        def report_commit(code):
            if code == 0 and proof:
                Path(proof).write_text(commit + '\n')
            return code
        if not rollback and hotfix and branch != main_branch:
            if commit != main_tip:
                raise Failed(f'the hotfix {commit[:12]} is not the tip of the remote `{main_branch}`')
        elif not rollback:
            if commit != released:
                raise Failed(f'{commit[:12]} is not the tip of the remote `{branch}`'
                             + ('; a hotfix goes out with `lat.py preauth do --action deploy '
                                f'--branch {branch} --commit {commit} --hotfix`' if commit == main_tip else ''))
            if branch != main_branch and (lacking := lat_preauth.lacks_main_problems(
                    top, source[1], remote, branch, main_tip, commit)):
                raise Failed(f'{lacking[0][1]}; {lacking[0][2]}')
        elif (source or site) and (
                not any(lat_preauth.is_ancestor(top, commit, tip) for tip in (released, main_tip) if tip)
                or not any(lat_preauth.same_commit(done, commit) for done in production_commits(top, site))):
            raise Failed(f'{commit[:12]} was not released to production before')
        if not source:
            return report_commit(release(top, commit, ('board',), released=False))
        release_dir().mkdir(parents=True, exist_ok=True)
        with (release_dir() / '.lock').open('w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Failed('another release is running') from None
            try:
                unnamed_edits(top, commit, args.keep_skill, args.replace_skill)
            except Failed as error:
                raise Failed(f'nothing was changed: {error}') from None
            return report_commit(release(top, commit, PARTS, released=rollback,
                                         keep=args.keep_skill, replace=args.replace_skill))
    except (Failed, OSError, RuntimeError, ValueError) as error:
        print(f'release: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
