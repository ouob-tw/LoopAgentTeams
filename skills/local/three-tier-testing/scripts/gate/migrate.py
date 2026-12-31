"""One-time rewrites of a project's gate settings: version 1 to 2, and many map files to a few.

Both compare what the gate reads before and after and write nothing when it differs. They change
only files Git has as committed, so Git is the way back.
"""

import fnmatch
import json
import re
import stat
import subprocess
from pathlib import Path

from .common import dir_key, git, git_paths, glob_match, repo_root, warn, write_file
from .config import (
    DERIVE_KEY, MAP_DIR, REGISTRY_NAME, add_map_files, derived_patterns, is_mapped, map_files, owning_dir,
    parse_registry, read_full_suites, read_local_only, read_map, read_release_flow)
from .shell import _carries_text, _normalize_pattern, affected_template, split_commands

MOST_FILES, WANTED_FILES = 15, 12
LINE = 110


def _root(repo):
    root = repo_root(Path(repo))
    if root is None:
        raise ValueError(f'{repo} is not a Git work tree')
    if not (root / REGISTRY_NAME).is_file():
        raise ValueError(f'no {REGISTRY_NAME} at {root}')
    return root


def _need_regular(root, names):
    """Refuse a symbolic link among these paths or the folders above them: Git holds only the
    link, not the file behind it, which may belong to another project."""
    for name in names:
        path = root
        for part in Path(name).parts:
            path = path / part
            if path.is_symlink():
                raise ValueError(f'{path} is a symbolic link; replace it with the files themselves first')
        if not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError(f'{path} is not a regular file')


def _map_names(root):
    """The map files as paths from root, all safe to read: no link to follow, no pipe to wait on."""
    folder = root / MAP_DIR
    if folder.is_symlink() or folder.exists() and not folder.is_dir():
        raise ValueError(f'{folder} is a symbolic link or no folder; replace it with a real folder first')
    names = [f'{MAP_DIR}/{path.name}' for path in map_files(root)]
    _need_regular(root, names)
    return names


def _need_committed(root, contents):
    """Refuse unless HEAD holds exactly these contents ({path: bytes}) as regular files."""
    _need_regular(root, contents)
    for name, content in contents.items():
        listed = git(['ls-tree', 'HEAD', '--', name], root).stdout.split()
        blob = (subprocess.run(['git', 'cat-file', 'blob', listed[2]], cwd=root, capture_output=True)
                if listed and listed[0] in ('100644', '100755') else None)
        if blob is None or blob.returncode or blob.stdout != content:
            raise ValueError(f'{name} is not in HEAD as it is now, so it could not be restored; commit it first')


def layout(value, indent=0):
    """JSON with every value that fits on one line kept on one line."""
    flat = json.dumps(value, ensure_ascii=False)
    if not value or not isinstance(value, (dict, list)) or indent and len(flat) + indent <= LINE:
        return flat
    pad = ' ' * (indent + 2)
    if isinstance(value, dict):
        lines = [f'{pad}{json.dumps(k, ensure_ascii=False)}: {layout(v, indent + 2)}' for k, v in value.items()]
        return '{\n' + ',\n'.join(lines) + '\n' + ' ' * indent + '}'
    return '[\n' + ',\n'.join(pad + layout(v, indent + 2) for v in value) + '\n' + ' ' * indent + ']'


# Version 1 to 2

def _caught(command, patterns):
    """Whether these patterns already catch all that derived_patterns(command) would, so that
    deriving them changes nothing the hook blocks."""
    listed = [p for p in map(_normalize_pattern, patterns) if p]
    named = [p for p in listed if p[0] not in '*?[']
    plain, *launched = (re.sub(r'\[([*?[])\]', r'\1', _normalize_pattern(p)) for p in derived_patterns(command))
    # Text such as `echo ...` is only matched by a pattern that names its first word.
    text = any(_carries_text(words) for words in split_commands(command))
    # The control character stands for any launcher: only a wildcard matches it, at any length.
    return (any(fnmatch.fnmatchcase(plain, p) for p in (named if text else listed))
            and all(any(all(fnmatch.fnmatchcase('\x01' * n + text[1:], p) for n in range(3)) for p in listed)
                    for text in launched))


def _nearest(pattern, suites):
    """The index of the suite this hook pattern is about: the one with the largest part of its
    command's words in the pattern. Only a matter of order: every pattern counts everywhere."""
    words = set(re.findall(r'[\w.:-]+', pattern))
    commands = [set(re.findall(r'[\w.:-]+', s['command'])) for s in suites]
    shared = [len(words & command) / max(len(command), 1) for command in commands]
    return shared.index(max(shared))


def converted(old):
    """(the version 2 registry for this version 1 one, notes on what was left out)."""
    if not isinstance(old, dict):
        raise ValueError(f'{REGISTRY_NAME} is not a JSON object')
    read_full_suites(old)  # refuses what version 1 could not read either
    notes, suites = [], []
    patterns = [p for p in old.get('suites') or [] if isinstance(p, str)]
    for i, entry in enumerate(old['full_suites']):
        kept = ('name', 'cwd', 'command', 'depends_on', 'local_only', 'container')
        suite = {'cwd': '.', **{k: entry[k] for k in kept if k in entry}}
        if dropped := sorted(set(entry) - set(kept)):
            notes.append(f'full_suites[{i}]: {", ".join(dropped)} was never read, so it is left out')
        if not _caught(suite['command'], patterns):
            suite['derive_hook'] = False
        suites.append(suite)
    derived = {p for s in suites if s.get('derive_hook', True) for p in derived_patterns(s['command'])}
    for pattern in dict.fromkeys(patterns):
        if pattern not in derived:
            suites[_nearest(pattern, suites)].setdefault('hook_patterns', []).append(pattern)
    result = {'version': 2}
    if isinstance(old.get('affected'), dict):
        _keep_underived(old['affected'].get('commands'), suites)
    for key, value in old.items():
        if key == 'suites' or key == 'version':
            continue
        if key == 'full_suites':
            result['suites'] = suites
        elif key == 'heavy':
            notes.append('heavy was no longer read, so it is left out')
        elif key == 'remote_checks':
            notes.append('remote_checks was no longer read, so it is left out; what still matters belongs in '
                         'remote_needs or the container environment')
        elif key == 'release_flow' and isinstance(value, dict):
            read_release_flow(old)  # integration equals integration_branch, which v2 names once
            result[key] = {k: v for k, v in value.items() if k != 'integration'}
        elif key == 'affected' and isinstance(value, dict):
            result[key] = _convert_affected(value, suites, old, notes)
        else:
            result[key] = value
    return result, notes


def _keep_underived(commands, suites):
    """Mark the suites version 2 would give an affected command that version 1 does not have."""
    taken = {dir_key(directory) for directory in commands} if isinstance(commands, dict) else set()
    for suite in suites:
        derived = affected_template(suite['command'])
        if derived and dir_key(str(Path(suite['cwd']) / derived[0])) not in taken:
            suite['derive_affected'] = False


def _convert_affected(affected, suites, old, notes):
    result = {k: v for k, v in affected.items() if k != 'commands'}
    if old.get('release_flow') is not None and 'full_suite_share' in result:
        del result['full_suite_share']
        notes.append('affected.full_suite_share is ignored with release_flow, so it is left out')
    places = [{'cwd': dir_key(s['cwd'])} for s in suites]
    commands = affected.get('commands')
    if not isinstance(commands, dict):
        return dict(result, commands=commands) if commands is not None else result
    left = {}
    # A suite's own directory first, so a command below it does not take its place.
    for directory in sorted(commands, key=lambda d: dir_key(d) not in {p['cwd'] for p in places}):
        owner = owning_dir(places, dir_key(directory))
        free = next((s for s, p in zip(suites, places) if p['cwd'] == owner and 'affected_command' not in s), None)
        if free is None:  # a directory no suite is registered for
            left[directory] = commands[directory]
            continue
        free['affected_command'] = commands[directory]
        if dir_key(directory) != owner:
            free['affected_cwd'] = directory
    return dict(result, commands=left) if left else result


def _effective(registry, root):
    """What the gate reads from a registry in the version 1 shape, for comparing two."""
    registry = json.loads(json.dumps(registry))
    add_map_files(root, registry)
    known = ('version', 'suites', 'heavy', 'remote_checks', 'full_suites', 'affected', DERIVE_KEY)
    return {'hook patterns': {p for p in registry.get('suites') or [] if isinstance(p, str)},
            'full suites': read_full_suites(registry),
            'suite container and local_only': [(s.get('container'), s.get('local_only', False))
                                               for s in registry['full_suites']],
            'local_only': read_local_only(registry), 'release_flow': read_release_flow(registry),
            'affected': read_map(registry) if is_mapped(registry) else registry.get('affected'),
            **{k: v for k, v in registry.items() if k not in known}}


def differences(old, new, root):
    """The settings that would mean something else in the version 2 registry `new`; [] when none."""
    parsed = parse_registry(json.dumps(new))
    before, after = _effective(old, root), _effective(parsed, root)
    listed, now = before.pop('hook patterns'), after.pop('hook patterns')
    extra = {p for s in new['suites'] if s.get('derive_hook', True)
             for p in derived_patterns(s['command']) if _caught(s['command'], listed)}
    found = [] if listed <= now <= listed | extra else ['hook patterns']
    return found + sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))


def cmd_migrate(repo, preview=False):
    root = _root(repo)
    path = root / REGISTRY_NAME
    _need_regular(root, [REGISTRY_NAME])
    _map_names(root)  # read below, to compare what both versions select
    original = path.read_bytes()
    old = parse_registry(original.decode())
    if isinstance(old, dict) and old.get('config_error'):
        raise ValueError(old['config_error'])
    if isinstance(old, dict) and old.get('version') == 2:
        print(f'No changes: {path} is already version 2')
        return 0
    new, notes = converted(old)
    if wrong := differences(old, new, root):
        raise ValueError(f'nothing was changed: version 2 would read differently in {", ".join(wrong)}')
    text = layout(new) + '\n'
    for note in notes:
        warn(note)
    if preview:
        print(text, end='')
        return 0
    _need_committed(root, {REGISTRY_NAME: original})
    _replace(path, original, text)
    print(f'Updated {path} to version 2: hook patterns, full suites, affected commands and every other '
          'setting read the same as before. Commit it.')
    return 0


def _replace(path, original, text):
    """write_file() without its backup, which would be a new file in the project: Git has the
    committed original."""
    if path.read_bytes() != original:
        raise ValueError(f'{path} changed while it was being read; retry')
    fresh = path.with_name(path.name + '.new')
    write_file(fresh, None, text)
    fresh.replace(path)


# Many map files to a few

def _folders(rule):
    """The folders above the first path of a rule, up to its first wildcard."""
    return tuple(re.split(r'[*?]', rule['paths'][0])[0].split('/')[:-1])


def grouped(rules):
    """{area: its rules}: the top-level folders, then the largest areas split by subfolder until
    there are WANTED_FILES. Depends on the rules alone."""
    groups = {}
    for rule in rules:
        groups.setdefault(_folders(rule)[:1], []).append(rule)
    while len(groups) > MOST_FILES:  # many top-level folders: the smallest share one file
        smallest = min((k for k in groups if k), key=lambda k: (len(groups[k]), k))
        groups.setdefault((), []).extend(groups.pop(smallest))
    while len(groups) < WANTED_FILES:
        for area in sorted((k for k in groups if k), key=lambda k: (-len(groups[k]), k)):
            if part := _largest_part(area, groups[area]):
                groups[part] = [r for r in groups[area] if _folders(r)[:len(part)] == part]
                groups[area] = [r for r in groups[area] if _folders(r)[:len(part)] != part]
                break
        else:
            break
    return groups


def _largest_part(area, rules):
    """The subfolder with most of the rules of an area, but not all of them."""
    depth = len(area) + 1
    while True:
        parts = {}
        for rule in rules:
            if len(_folders(rule)) >= depth:
                parts.setdefault(_folders(rule)[:depth], []).append(rule)
        if not parts:
            return None
        part = min(parts, key=lambda k: (-len(parts[k]), k))
        if len(parts[part]) < len(rules):
            return part if len(parts[part]) > 1 else None
        depth += 1


def compacted(rules):
    """{file name: text} for these rules, each kept as written, once and in sorted order."""
    def key(rule):
        return json.dumps([rule['paths'], rule['tests'], rule], sort_keys=True, ensure_ascii=False)
    unique = [rule for _, rule in sorted({key(rule): rule for rule in rules}.items())]
    files = {}
    for area, kept in sorted(grouped(unique).items()):
        name = base = re.sub(r'[^a-z0-9]+', '-', '-'.join(area).lower()).strip('-') or 'project'
        number = 1
        while f'{name}.json' in files:
            number += 1
            name = f'{base}-{number}'
        lines = ',\n'.join('  ' + json.dumps(rule, ensure_ascii=False) for rule in sorted(kept, key=key))
        files[f'{name}.json'] = f'{{"map": [\n{lines}\n]}}\n'
    return files


def selection(root, amap):
    """What a change of each file of the repository selects, and why. The map files themselves
    are left out: they select what they hold, which is what moves."""
    from .affected import select_tests
    files = [p for p in git_paths(['ls-files', '-co', '--exclude-standard'], root)
             if not glob_match(p, f'{MAP_DIR}/**')]
    selected, fallback = select_tests(root, files, amap)
    return {test: sorted(set(why)) for test, why in selected.items()}, sorted(set(fallback)), len(files)


def _map_of(root):
    registry = parse_registry((root / REGISTRY_NAME).read_text())
    own = len((registry.get('affected') or {}).get('map') or []) if isinstance(registry, dict) else 0
    add_map_files(root, registry)
    amap = read_map(registry) if is_mapped(registry) else None
    return amap, own


def cmd_compact_map(repo, preview=False):
    root = _root(repo)
    folder = root / MAP_DIR
    _need_regular(root, [REGISTRY_NAME])
    before = {Path(name).name: (root / name).read_bytes() for name in _map_names(root)}
    if not before:
        print(f'No changes: {folder} has no map files')
        return 0
    if len(before) <= MOST_FILES:
        print(f'No changes: {folder} has {len(before)} map files, and up to {MOST_FILES} are fine')
        return 0
    for name, content in before.items():
        if other := sorted(set(json.loads(content)) - {'map'}):
            raise ValueError(f'{folder / name} also holds {", ".join(other)}, which would be lost; move it first')
    amap, own = _map_of(root)
    if amap is None:
        raise ValueError(f'the map files in {folder} hold no rules')
    files = compacted(amap['rules'][own:])
    rules = [rule for text in files.values() for rule in json.loads(text)['map']]
    was = selection(root, amap)
    if selection(root, dict(amap, rules=[*amap['rules'][:own], *rules])) != was:
        raise ValueError('nothing was changed: the merged map would select other tests')
    summary = (f'{len(before)} map files to {len(files)}, {len(amap["rules"]) - own} rules to {len(rules)}; '
               f'the selection for each of {was[2]} files is the same')
    if preview:
        for name, text in files.items():
            print(f'{MAP_DIR}/{name}: {len(json.loads(text)["map"])} rules')
        print(f'Preview: {summary}')
        return 0
    _need_committed(root, {f'{MAP_DIR}/{name}': content for name, content in before.items()})
    # The new files first: stopped halfway, the map only holds some rules twice.
    for name, text in files.items():
        if name in before:
            _replace(folder / name, before[name], text)
        else:
            write_file(folder / name, None, text)
    for name in before.keys() - files.keys():
        if (folder / name).read_bytes() != before[name]:
            raise ValueError(f'{folder / name} changed meanwhile and was kept; run compact-map again')
        (folder / name).unlink()
    after = _map_of(root)[0]
    if after is None or selection(root, after)[:2] != was[:2]:
        raise ValueError(f'the map on disk selects other tests; restore it with `git checkout -- {MAP_DIR}` '
                         'and remove the new files')
    print(f'Updated {folder}: {summary}. Commit it.')
    return 0
