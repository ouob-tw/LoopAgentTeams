"""What a result is valid for: content trees, environment versions and suite fingerprints."""

import hashlib
import os
import re
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path

from .common import common_dir, dir_key, git, git_paths, glob_match, included_files, rel_cwd, repo_root
from .config import (
    LOCAL_ONLY_KEY, MAP_DIR, REGISTRY_NAME, _registered_suites, include_patterns, load_registry,
    owning_dir, read_full_suites, read_local_only, suite_cwd, suite_dirs)
from .shell import (
    UnreadableShellInput, _matches_patterns, _strip_assignments, is_full_suite, normalize_command,
    split_commands)

# In the fingerprint of every full suite that declares `depends_on`.
GATE_WIDE = (REGISTRY_NAME, f'{MAP_DIR}/**', '.gitignore')
WORKTREE_PLACEHOLDER = '<worktree>'


def content_tree(root, include=(), commit=None, scope=None):
    """Tree hash of tracked plus unignored new files (or of commit's tree when given), plus
    the `include` paths from the work tree, via a throwaway index so the real one is
    untouched. With scope (path globs), only the files matching one of them count."""
    with tempfile.TemporaryDirectory(prefix='suite-gate-') as tmp:
        env = _fill_index(root, Path(tmp) / 'index', include, commit)
        if scope is not None:
            kept = [e for e in _index_entries(root, env)
                    if any(glob_match(e.split('\t', 1)[1], p) for p in scope)]
            env = dict(env, GIT_INDEX_FILE=str(Path(tmp) / 'scoped'))
            result = subprocess.run(['git', 'update-index', '-z', '--index-info'], cwd=root,
                                    env=env, input=''.join(e + '\0' for e in kept),
                                    capture_output=True, text=True)
            if result.returncode != 0:
                raise RuntimeError(f'git update-index failed: {result.stderr.strip()}')
        result = git(['write-tree'], root, env)
        if result.returncode != 0:
            raise RuntimeError(f'git write-tree failed: {result.stderr.strip()}')
        return result.stdout.strip()


def _fill_index(root, index, include=(), commit=None):
    env = dict(os.environ, GIT_INDEX_FILE=str(index))
    if commit:
        steps = [['read-tree', commit]]
    else:
        real = git(['rev-parse', '--git-path', 'index'], root).stdout.strip()
        if real and (root / real).is_file():
            # copy2 keeps the index mtime, which Git needs to re-check racily clean entries
            shutil.copy2(root / real, index)
        steps = [['add', '-A', '--', '.']]
    extra = included_files(root, include)
    if extra:
        steps.append(['add', '-f', '--', *extra])
    for step in steps:
        result = git(step, root, env)
        if result.returncode != 0:
            raise RuntimeError(f'git {" ".join(step[:2])} failed: {result.stderr.strip()}')
    return env


def _index_entries(root, env):
    listed = git(['ls-files', '--stage', '-z'], root, env)
    if listed.returncode != 0:
        raise RuntimeError(f'git ls-files failed: {listed.stderr.strip()}')
    return [e for e in listed.stdout.split('\0') if e]


def digest(tree, argv, rel, envversion=None):
    mode = 'shell' if len(argv) == 1 else 'exec'
    command = normalize_command(argv)
    content = f'{tree}\0{mode}\0{command}\0{rel}'
    if envversion is not None:
        content += f'\0{envversion}'
    return hashlib.sha256(content.encode()).hexdigest()


def matching_full_suite(root, registry, rel, argv):
    if len(argv) != 1:
        return None
    try:
        suites = read_full_suites(registry)
    except ValueError:
        return None
    command = normalize_command(argv)
    return next((s for s in suites if s['command'] == command
                 and rel_cwd(root, suite_cwd(root, s)) == rel), None)


def suite_scope(root, registry, rel, argv):
    suite = matching_full_suite(root, registry, rel, argv)
    if rel == '.' or suite is None or suite.get('depends_on') is None:
        return None
    return [f'{rel}/**', *GATE_WIDE, *include_patterns(registry), *suite['depends_on']]


def full_suite_envversion(root, registry, rel, argv, commit=None):
    if not suite_container_enabled(registry, rel):
        return None
    if commit is None and not os.path.lexists(root / ENV_DOCKERFILE):
        return None
    if local_only_reason(root, root / rel, argv, registry, commit=commit):
        return None
    try:
        return environment_version(root, commit=commit)
    except ValueError:
        # Keep invalid contracts distinct from an absent image and let the runner
        # report the description fault and fall back through the normal path.
        return 'invalid-environment'


def fingerprint(cwd, argv, *, full_suite=True):
    """Fingerprint and its content scope, or None outside a Git work tree."""
    root = repo_root(cwd)
    if root is None:
        return None
    registry = load_registry(cwd) or {}
    rel = rel_cwd(root, cwd)
    scope = suite_scope(root, registry, rel, argv)
    tree = content_tree(root, include_patterns(registry), scope=scope)
    version = (full_suite_envversion(root, registry, rel, argv)
               if full_suite and matching_full_suite(root, registry, rel, argv) else None)
    return {'fingerprint': digest(tree, argv, rel, version), 'tree': tree, 'scope': scope,
            'image_version': version, 'repo': str(root),
            'rel_cwd': rel, 'profile_key': profile_key(root, rel, normalize_command(argv))}


def profile_key(root, rel, command):
    for path in sorted({str(root), str(root.resolve())}, key=len, reverse=True):
        command = re.sub(re.escape(path) + r'(?![\w.-])', WORKTREE_PLACEHOLDER, command)
    return {'repo': str(common_dir(root)),
            'rel_cwd': rel, 'command': command}


ENV_DIR = '.suite-gate/env'
ENV_DOCKERFILE = f'{ENV_DIR}/Dockerfile'
ENV_INPUTS = f'{ENV_DIR}/inputs.txt'


def suite_container_enabled(registry, rel):
    suites = registry.get('full_suites')
    if not isinstance(suites, list):
        return True
    return not any(isinstance(suite, dict) and suite.get('container') is False
                   and isinstance(suite.get('cwd', '.'), str)
                   and dir_key(suite.get('cwd', '.')) == rel
                   for suite in suites)


def environment_path(root, path, error):
    target = root / path
    if target.is_symlink() or not target.is_file() or not target.resolve().is_relative_to(root):
        raise ValueError(error)
    return target


def environment_file(root, path, error, commit=None, *, optional=False):
    if commit is None:
        if optional and not os.path.lexists(root / path):
            return None
        return environment_path(root, path, error).read_bytes()
    entry = git(['--literal-pathspecs', 'ls-tree', commit, '--', path.as_posix()], root)
    if entry.returncode:
        raise RuntimeError(f'git ls-tree failed: {entry.stderr.strip()}')
    if not entry.stdout:
        if optional:
            return None
        raise ValueError(error)
    mode, _, oid = entry.stdout.partition('\t')[0].split()
    if mode not in ('100644', '100755'):
        raise ValueError(error)
    data = subprocess.run(['git', 'cat-file', 'blob', oid], cwd=root, capture_output=True)
    if data.returncode:
        raise RuntimeError(f'git cat-file failed: {data.stderr.decode(errors="replace").strip()}')
    return data.stdout


def environment_version(root, *, context=None, commit=None):
    """Hash the image contract in order, copying build files only for a build."""
    try:
        dockerfile_error = f'{ENV_DOCKERFILE} must be an ordinary file'
        inputs_error = f'{ENV_INPUTS} must be an ordinary file'
        if context is None:
            dockerfile = environment_file(root, Path(ENV_DOCKERFILE), dockerfile_error,
                                          commit, optional=True)
            if dockerfile is None:
                return None
            listing = environment_file(root, Path(ENV_INPUTS), inputs_error, commit)
        else:
            if not os.path.lexists(root / ENV_DOCKERFILE):
                return None
            environment_path(root, Path(ENV_DOCKERFILE), dockerfile_error)
            environment_path(root, Path(ENV_INPUTS), inputs_error)
            shutil.copytree(root / ENV_DIR, context, symlinks=True)
            dockerfile = environment_file(context, Path('Dockerfile'), dockerfile_error)
            listing = environment_file(context, Path('inputs.txt'), inputs_error)
            inputs = context / 'inputs'
            if inputs.is_symlink() or inputs.is_file():
                inputs.unlink()
            elif inputs.is_dir():
                shutil.rmtree(inputs)
        digest = hashlib.sha256(dockerfile)
        digest.update(listing)
        for number, line in enumerate(listing.decode().splitlines(), 1):
            item = line.strip()
            if not item or item.startswith('#'):
                continue
            path = Path(item)
            error = f'{ENV_INPUTS}:{number} must name a repository-relative ordinary file'
            if path.is_absolute() or '..' in path.parts:
                raise ValueError(error)
            content = environment_file(root, path, error, commit)
            digest.update(content)
            if context is not None:
                copied = inputs / path
                copied.parent.mkdir(parents=True, exist_ok=True)
                copied.write_bytes(content)
    except (OSError, UnicodeError) as exc:
        raise ValueError(f'cannot read environment contract: {exc}') from None
    return digest.hexdigest()[:12]


def command_paths(root, cwd, text, files):
    try:
        commands = split_commands(text)
    except UnreadableShellInput:
        return []
    found, base = [], Path(cwd).resolve()
    for words in commands:
        for word in _strip_assignments(words):  # the program too: ./tests/live.sh
            word = word.split('=', 1)[1] if word.startswith('-') and '=' in word else word
            if not word or word.startswith('-'):
                continue
            target = os.path.relpath(os.path.normpath(base / word), root.resolve())
            if target == '.' or target.startswith('..'):
                continue
            found += [f for f in files if f == target or f.startswith(target + '/')]
    return list(dict.fromkeys(found))


def local_only_reason(root, cwd, argv, registry, tests=None, check=False, paths_from=None, *, commit=None):
    """Why the run of argv in cwd has to stay on this host by the registry's local_only
    marks, or None. It stays when its command matches `local_only.commands`, when it is a
    full suite marked `local_only`, or when a file it runs matches `local_only.paths` or lies
    in the directory of a marked full suite. The files are tests (repo paths, an affected
    group's) or those its words name; a full suite (registered, or by is_full_suite()) or a
    command that names none also runs its whole directory (the files no nested full suite's
    directory holds), except a check, which runs no test file. paths_from = (globs, where
    they are listed) judges by those path globs alone, as a host entry's local_only."""
    try:
        paths, commands, flagged = read_local_only(registry)
    except ValueError as exc:
        return f'the {LOCAL_ONLY_KEY} marks in {REGISTRY_NAME} cannot be read ({exc})'
    listed = f'{LOCAL_ONLY_KEY}.paths {{}} in {REGISTRY_NAME}'
    if paths_from is not None:
        (paths, where), commands, flagged = paths_from, [], []
        listed = f'{{}} in {where}'
    if not (paths or commands or flagged):
        return None
    text = argv[0] if len(argv) == 1 else shlex.join(argv)
    try:
        if commands and _matches_patterns(split_commands(text), commands):
            return f'its command matches {LOCAL_ONLY_KEY}.commands in {REGISTRY_NAME}'
    except UnreadableShellInput:
        return 'its command cannot be read to check the local_only marks'
    rel = rel_cwd(root, cwd)
    command = normalize_command(argv)
    if any(s['cwd'] == rel and s['command'] == command for s in flagged):
        return f'it is a full suite marked {LOCAL_ONLY_KEY} in {REGISTRY_NAME}'
    suites = suite_dirs(registry)
    marked = {s['cwd'] for s in flagged}
    if check:
        if owning_dir(suites, rel) in marked:
            return (f'it runs in {rel}, in the directory of a full suite marked '
                    f'{LOCAL_ONLY_KEY}')
    if tests is None:
        files = (git_paths(['ls-tree', '-r', '--name-only', commit], root) if commit is not None
                 else git_paths(['ls-files', '-co', '--exclude-standard'], root))
        tests = command_paths(root, cwd, text, files)
        # A full suite runs its directory whatever files its command names (a runner
        # script, a config).
        whole = not check and (not tests or is_full_suite(text, cwd, registry) or any(
            s['cwd'] == rel and s['command'] == command
            for s in _registered_suites(registry)))
        if whole:
            mine = owning_dir(suites, rel)
            tests = tests + [f for f in files if (rel == '.' or f.startswith(rel + '/'))
                             and owning_dir(suites, f) == mine]
    for test in tests:
        hit = next((p for p in paths if glob_match(test, p)), None)
        if hit:
            return f'it runs {test}, marked by {listed.format(hit)}'
        if owning_dir(suites, test) in marked:
            return (f'it runs {test}, in the directory of a full suite marked '
                    f'{LOCAL_ONLY_KEY} in {REGISTRY_NAME}')
    return None


def suite_key(root, suite):
    return profile_key(root, suite['cwd'], suite['command'])
