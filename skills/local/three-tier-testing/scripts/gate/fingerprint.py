"""What a result is valid for: content trees, environment versions and suite fingerprints."""

import bisect
import contextlib
import functools
import hashlib
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from .common import (
    _glob_regex, common_dir, dir_key, git, git_paths, glob_match, included_files, rel_cwd, repo_root)
from .config import (
    LOCAL_ONLY_KEY, MAP_DIR, REGISTRY_NAME, _registered_suites, include_patterns, load_registry,
    owning_dir, read_full_suites, read_local_only, suite_cwd, suite_dirs)
from .shell import (
    UnreadableShellInput, _matches_patterns, _strip_assignments, is_full_suite, normalize_command,
    split_commands)

# In the fingerprint of every full suite that declares `depends_on`.
GATE_WIDE = (REGISTRY_NAME, f'{MAP_DIR}/**', '.gitignore')
WORKTREE_PLACEHOLDER = '<worktree>'


FULL_ID = re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
GLOB_CHARS = re.compile(r'[*?]')
# Attributes and settings under which the stored content or mode differs from the file's own.
CONVERTING_ATTRIBUTES = ('text', 'crlf', 'eol', 'ident', 'filter', 'working-tree-encoding')
CONVERTING_CONFIG = {'core.autocrlf': 'false', 'core.filemode': 'true', 'core.symlinks': 'true',
                     'core.ignorecase': 'false'}


def compile_globs(patterns):
    """Compile the globs ahead of matching. One without a wildcard is compared as text."""
    for pattern in dict.fromkeys(patterns):
        if GLOB_CHARS.search(pattern):
            _glob_regex(pattern)


class PathIndex:
    """A fixed list of paths that answers which of them a glob matches, as glob_match() does.
    The part of a glob before its first wildcard narrows the paths by binary search, so a
    literal path or a `dir/**` never looks at the others."""

    def __init__(self, paths):
        self.paths = list(paths)
        self._order = sorted(range(len(self.paths)), key=self.paths.__getitem__)
        self._sorted = [self.paths[i] for i in self._order]
        self._found = {}

    def _span(self, prefix):
        low = bisect.bisect_left(self._sorted, prefix)
        high = bisect.bisect_left(self._sorted, prefix + chr(sys.maxunicode), low)
        return low, high

    def positions(self, pattern):
        """The positions in `paths` of those the glob matches."""
        found = self._found.get(pattern)
        if found is None:
            wildcard = GLOB_CHARS.search(pattern)
            if wildcard is None:
                low = bisect.bisect_left(self._sorted, pattern)
                found = frozenset(self._order[low:bisect.bisect_right(self._sorted, pattern, low)])
            else:
                low, high = self._span(pattern[:wildcard.start()])
                found = frozenset(self._order[i] for i in range(low, high)
                                  if glob_match(self._sorted[i], pattern))
            self._found[pattern] = found
        return found

    def matching(self, patterns):
        """The paths at least one glob matches, in their listed order."""
        return [self.paths[i] for i in sorted(frozenset().union(*map(self.positions, patterns)))]

    def holds_directory(self, path):
        low, high = self._span(path + '/')
        return low < high


def _tree_id(entries, algorithm):
    """The id `git write-tree` gives an index of these (path, mode, id) entries. They come in
    index order (whole paths as bytes), which is also the order inside each tree object:
    there a directory sorts as if its name ended in a slash."""
    def close():
        name, body = names.pop(), bodies.pop()
        tree = hashlib.new(algorithm, b'tree %d\0' % len(body) + body, usedforsecurity=False).digest()
        if not bodies:
            return tree.hex()
        bodies[-1] += b'40000 ' + name + b'\0' + tree
        return None

    names, bodies, current = [b''], [bytearray()], []
    for path, mode, oid in entries:
        *parents, name = os.fsencode(path).split(b'/')
        if parents != current:
            shared = 0
            while shared < min(len(parents), len(current)) and parents[shared] == current[shared]:
                shared += 1
            while len(names) > shared + 1:
                close()
            for parent in parents[shared:]:
                names.append(parent)
                bodies.append(bytearray())
            current = parents
        bodies[-1] += mode.encode() + b' ' + name + b'\0' + bytes.fromhex(oid)
    while len(names) > 1:
        close()
    return close()


class Snapshot:
    """The files of one content: (path, mode, blob id) entries in index order. It gives the
    tree ids of the whole and of any scope of it without a further Git call."""

    def __init__(self, entries, algorithm):
        self.entries, self.algorithm = entries, algorithm
        self.index = PathIndex(path for path, _, _ in entries)
        self._trees = {}
        self.image_version = None  # (environment_version(),) once read, for a commit

    @functools.cached_property
    def by_path(self):
        return {path: (mode, oid) for path, mode, oid in self.entries}

    def tree(self, scope=None):
        kept = None if scope is None else frozenset().union(*map(self.index.positions, scope))
        if kept not in self._trees:
            entries = self.entries if kept is None else [self.entries[i] for i in sorted(kept)]
            self._trees[kept] = _tree_id(entries, self.algorithm)
        return self._trees[kept]

    def folder_trees(self, folder):
        """{directory: its tree id} for folder and each directory above it below the root;
        one without files is left out."""
        found = {}
        for path in (*_parents(folder), folder):
            inside = [(name[len(path) + 1:], mode, oid) for name, mode, oid in self.entries
                      if name.startswith(path + '/')]
            if inside:
                found[path] = _tree_id(inside, self.algorithm)
        return found


def _git_bytes(args, root, env=None):
    result = subprocess.run(['git', *args], cwd=root, env=env, capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(f'git {args[0]} failed: {result.stderr.decode(errors="replace").strip()}')
    return result.stdout


def _records(output):
    return [os.fsdecode(record) for record in output.split(b'\0') if record]


def _algorithm(oid):
    return 'sha256' if len(oid) == 64 else 'sha1'


def commit_snapshot(root, commit):
    """The Snapshot of a commit (or tree). A full id names fixed content, so its snapshot is
    kept for the next suites; any other name is looked up each time."""
    if commit == 'HEAD':
        commit = _head_id(root) or commit
    if not FULL_ID.fullmatch(commit):
        found = git(['rev-parse', '--verify', '--quiet', '--end-of-options', commit], root)
        if found.returncode != 0:
            raise RuntimeError(f'git rev-parse failed: {commit} is not in this repository')
        commit = found.stdout.strip()
    return _snapshot_of(str(root), commit)


def _head_id(root):
    """The id HEAD has, read from its files because every suite of a batch asks; None when only
    Git can tell (a packed branch, an unusual layout)."""
    if 'GIT_DIR' in os.environ:
        return None
    try:
        folder = root / '.git'
        if folder.is_file():  # a linked work tree
            folder = root / folder.read_text().removeprefix('gitdir:').strip()
        value = (folder / 'HEAD').read_text().strip()
        if value.startswith('ref: refs/heads/'):
            shared = folder / 'commondir'
            common = folder / shared.read_text().strip() if shared.is_file() else folder
            value = (common / value.removeprefix('ref: ')).read_text().strip()
    except (OSError, UnicodeError):
        return None
    return value if FULL_ID.fullmatch(value) else None


@functools.lru_cache(maxsize=8)
def _snapshot_of(root, oid):
    entries = []
    for record in _records(_git_bytes(['ls-tree', '-r', '-z', '--full-tree', oid], root)):
        head, path = record.split('\t', 1)
        mode, _, blob = head.split()
        entries.append((path, _index_mode(int(mode, 8)), blob))
    return Snapshot(entries, _algorithm(oid))


def _index_mode(mode):
    """A file mode as the Git index keeps it (old trees hold modes such as 100664)."""
    if stat.S_ISLNK(mode) or mode & 0o170000 == 0o160000:
        return f'{mode & 0o170000:o}'
    return '100755' if mode & 0o100 else '100644'


class _NeedsGit(Exception):
    """This content has something only Git itself can turn into index entries."""


def _file_entry(root, path, algorithm):
    """The index entry `git add` makes for a file it stores as it is."""
    target = os.path.join(root, path)
    try:
        mode = os.lstat(target).st_mode
        if stat.S_ISLNK(mode):
            data = os.fsencode(os.readlink(target))
        elif stat.S_ISREG(mode):
            with open(target, 'rb') as file:
                data = file.read()
        else:
            raise _NeedsGit
    except OSError:
        raise _NeedsGit from None
    blob = hashlib.new(algorithm, b'blob %d\0' % len(data), usedforsecurity=False)
    blob.update(data)
    return path, _index_mode(mode), blob.hexdigest()


def _check_stored_as_is(root, config, paths):
    """_NeedsGit when Git may convert the content or mode of one of these files."""
    if not paths:
        return
    if any(config.get(key, plain) != plain for key, plain in CONVERTING_CONFIG.items()):
        raise _NeedsGit
    listing = b''.join(os.fsencode(path) + b'\0' for path in paths)
    result = subprocess.run(['git', 'check-attr', '-z', '--stdin', *CONVERTING_ATTRIBUTES],
                            cwd=root, input=listing, capture_output=True)
    if result.returncode != 0 or any(value not in (b'unspecified', b'unset')
                                     for value in result.stdout.split(b'\0')[2::3]):
        raise _NeedsGit


def _git_config(root):
    names = '|'.join(re.escape(key) for key in (*CONVERTING_CONFIG, 'extensions.objectformat'))
    result = subprocess.run(['git', 'config', '-z', '--get-regexp', f'^({names})$'], cwd=root,
                            capture_output=True)
    if result.returncode not in (0, 1):  # 1: none is set
        raise RuntimeError(f'git config failed: {result.stderr.decode(errors="replace").strip()}')
    config = {}
    for record in _records(result.stdout):
        key, valued, value = record.partition('\n')
        value = value.lower() if valued else 'true'
        config[key] = {'yes': 'true', 'on': 'true', '1': 'true',
                       'no': 'false', 'off': 'false', '0': 'false', '': 'false'}.get(value, value)
    return config


def _parents(path):
    return [path[:i] for i, char in enumerate(path) if char == '/']


def _included(root, include):
    """The included files, all of them ones `git add -f` takes literally and as plain files."""
    found = included_files(root, include)
    parents = {parent for path in found for parent in _parents(path)}
    if any(path.startswith(':') or re.search(r'[*?\[\\]', path) for path in found) or any(
            (root / parent).is_symlink() or os.path.lexists(root / parent / '.git')
            for parent in parents):
        raise _NeedsGit
    return found


def _with_files(entries, files):
    """The entries with these files added; a file replaces a directory of its name and the
    other way round, as in the index."""
    if not files:
        return entries
    added = {entry[0]: entry for entry in files}
    parents = {parent for path in added for parent in _parents(path)}
    kept = [entry for entry in entries if entry[0] not in added and entry[0] not in parents
            and added.keys().isdisjoint(_parents(entry[0]))]
    return sorted([*kept, *added.values()], key=lambda entry: os.fsencode(entry[0]))


def _worktree_changes(root):
    """(paths to read from the work tree, paths whose index entry no longer counts)."""
    env = dict(os.environ, GIT_OPTIONAL_LOCKS='0')  # leave the real index alone
    output = _git_bytes(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames',
                         '--ignore-submodules=dirty'], root, env)
    read, dropped = [], set()
    for record in _records(output):
        kind = record[0]
        if kind == '?':
            if record.endswith('/'):  # a repository inside this one
                raise _NeedsGit
            read.append(record[2:])
        elif kind == '1':
            _, states, _, _, _, mode, _, _, path = record.split(' ', 8)
            if states[1] == '.':
                continue
            dropped.add(path)
            if states[1] != 'D':
                if mode == '160000':
                    raise _NeedsGit
                read.append(path)
        elif kind == 'u':
            path = record.split(' ', 10)[10]
            dropped.add(path)
            if os.path.lexists(os.path.join(root, path)):
                read.append(path)
        else:
            raise _NeedsGit
    return read, dropped


def _worktree_snapshot(root, include):
    config = _git_config(root)
    algorithm = config.get('extensions.objectformat', 'sha1')
    read, dropped = _worktree_changes(root)
    entries = []
    for record in _records(_git_bytes(['ls-files', '--stage', '-z', '--full-name'], root)):
        head, path = record.split('\t', 1)
        mode, oid, _ = head.split()
        if path not in dropped:
            entries.append((path, mode, oid))
    known = {entry[0] for entry in entries}.union(read)
    read += [path for path in _included(root, include) if path not in known]
    _check_stored_as_is(root, config, read)
    return Snapshot(_with_files(entries, [_file_entry(root, path, algorithm) for path in read]),
                    algorithm)


def content_snapshot(root, include=(), commit=None):
    """The Snapshot of the tracked plus unignored new files (or of commit when given), plus the
    `include` files from the work tree. Nothing is written to the repository."""
    try:
        if not commit:
            return _worktree_snapshot(root, include)
        snapshot = commit_snapshot(root, commit)
        found = _included(root, include)
        if not found:
            return snapshot
        _check_stored_as_is(root, _git_config(root), found)
        return Snapshot(_with_files(snapshot.entries, [
            _file_entry(root, path, snapshot.algorithm) for path in found]), snapshot.algorithm)
    except _NeedsGit:
        with tempfile.TemporaryDirectory(prefix='suite-gate-') as tmp:
            env = _fill_index(root, Path(tmp) / 'index', include, commit)
            entries = [(path, mode, oid) for mode, oid, _, path in
                       (re.split('[ \t]', entry, maxsplit=3) for entry in _index_entries(root, env))]
            tree = _git_bytes(['write-tree'], root, env).decode().strip()
            return Snapshot(entries, _algorithm(tree))


def content_tree(root, include=(), commit=None, scope=None):
    """Tree hash of tracked plus unignored new files (or of commit's tree when given), plus
    the `include` paths from the work tree. It is the id `git write-tree` would give, but no
    object is written: only a commit's own trees can be read back by it (see stored_tree()).
    With scope (path globs), only the files matching one of them count."""
    return content_snapshot(root, include, commit).tree(scope)


def stored_tree(root, include=(), commit=None):
    """content_tree() for a caller that goes on to read the tree from the repository: its
    objects are written there."""
    with tempfile.TemporaryDirectory(prefix='suite-gate-') as tmp:
        env = _fill_index(root, Path(tmp) / 'index', include, commit, store=True)
        return _git_bytes(['write-tree'], root, env).decode().strip()


def _fill_index(root, index, include=(), commit=None, *, store=False):
    """The environment of a throwaway index filled by Git itself. New objects go beside that
    index, or into the repository with store."""
    env = dict(os.environ, GIT_INDEX_FILE=str(index))
    if not store:
        objects = (root / git(['rev-parse', '--git-path', 'objects'], root).stdout.strip()).resolve()
        quoted = str(objects).replace('\\', '\\\\').replace('"', '\\"')
        others = os.environ.get('GIT_ALTERNATE_OBJECT_DIRECTORIES')
        own = index.parent / 'objects'
        own.mkdir(exist_ok=True)
        env.update(GIT_OBJECT_DIRECTORY=str(own),
                   GIT_ALTERNATE_OBJECT_DIRECTORIES=f'"{quoted}"' + (f':{others}' if others else ''))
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
    return _records(_git_bytes(['ls-files', '--stage', '-z'], root, env))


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
    snapshot = content_snapshot(root, include_patterns(registry))
    tree = snapshot.tree(scope)
    version = (full_suite_envversion(root, registry, rel, argv)
               if full_suite and matching_full_suite(root, registry, rel, argv) else None)
    # The tree itself is not stored, so a whole-tree result names the folders it can speak for.
    folders = snapshot.folder_trees(rel) if scope is None else {}
    return {'fingerprint': digest(tree, argv, rel, version), 'tree': tree, 'scope': scope,
            'folder_trees': folders,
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


def environment_file(root, path, error, *, optional=False):
    if optional and not os.path.lexists(root / path):
        return None
    return environment_path(root, path, error).read_bytes()


@contextlib.contextmanager
def commit_files(root, commit):
    """environment_file() for the files of commit, all read through one `git cat-file --batch`."""
    snapshot = commit_snapshot(root, commit)
    reader = None

    def read(root, path, error, *, optional=False):
        nonlocal reader
        name = path.as_posix()
        mode, oid = snapshot.by_path.get(name, (None, None))
        if mode is None and optional and not snapshot.index.holds_directory(name):
            return None
        if mode not in ('100644', '100755'):
            raise ValueError(error)
        if reader is None:
            reader = subprocess.Popen(['git', 'cat-file', '--batch'], cwd=root,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL)
        try:
            reader.stdin.write(oid.encode() + b'\n')
            reader.stdin.flush()
            header = reader.stdout.readline().split()
            data = reader.stdout.read(int(header[2]) + 1)[:-1] if len(header) == 3 else None
        except BrokenPipeError:
            data = None
        if data is None or len(data) != int(header[2]):
            raise RuntimeError(f'git cat-file failed: cannot read {name} of {commit}')
        return data

    try:
        yield read
    finally:
        if reader is not None:
            with contextlib.suppress(BrokenPipeError):
                reader.stdin.close()
            reader.stdout.close()
            reader.wait()


def environment_version(root, *, context=None, commit=None):
    """Hash the image contract in order, copying build files only for a build."""
    if commit is None:
        return _environment_version(root, environment_file, context)
    snapshot = commit_snapshot(root, commit)
    if snapshot.image_version is None:
        with commit_files(root, commit) as read:
            snapshot.image_version = (_environment_version(root, read),)
    return snapshot.image_version[0]


def _environment_version(root, read, context=None):
    try:
        dockerfile_error = f'{ENV_DOCKERFILE} must be an ordinary file'
        inputs_error = f'{ENV_INPUTS} must be an ordinary file'
        if context is None:
            dockerfile = read(root, Path(ENV_DOCKERFILE), dockerfile_error, optional=True)
            if dockerfile is None:
                return None
            listing = read(root, Path(ENV_INPUTS), inputs_error)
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
            content = read(root, path, error)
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
        files = (commit_snapshot(root, commit).index.paths if commit is not None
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
