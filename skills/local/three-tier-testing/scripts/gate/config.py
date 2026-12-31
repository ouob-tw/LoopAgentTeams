"""The host config and the project registry (.suite-gate.json with .suite-gate.d), read and checked.

A registry is written in one of two formats. Version 1 lists the hook patterns (`suites`), the
full suites and the affected commands apart; version 2 (`"version": 2`) defines each suite once
under `suites`. parse_registry() turns version 2 into the version 1 shape, so everything else
reads only that one, also when the commits compared use different formats.
"""

import json
import math
import os
import re
import shlex
from pathlib import Path

from .common import dir_key, git, repo_root, string_list, warn, warn_once

REGISTRY_NAME = '.suite-gate.json'
MAP_DIR = '.suite-gate.d'  # more affected.map rules, one file per topic
MAP_FILES_LIMIT = 20  # above this, loading the registry reminds to run compact-map
DEFAULTS = {'min_slots': 1, 'max_slots': 8, 'poll_seconds': 1.0, 'report_seconds': 30.0,
            'sample_seconds': 2.0, 'brake_io_high': 40.0, 'brake_io_low': 20.0,
            'brake_cpu_high': 50.0, 'brake_cpu_low': 25.0, 'default_cores': 4.0,
            'default_mem_gb': 4.0, 'mem_reserve_gb': 8.0, 'profile_history': 5,
            'reclaim_grace_seconds': 600.0, 'remote_connect_seconds': 5, 'remote_mem_gb': 16.0,
            'remote_prepare_seconds': 1800.0, 'remote_lost_seconds': 600.0,
            'remote_retry_seconds': 30.0, 'remote_heartbeat_seconds': 30.0,
            'remote_cache_days': 14, 'remote_gap_hours': 24.0}
# The smallest value each key accepts; an int default takes whole numbers only.
MINIMUMS = {'min_slots': 0, 'max_slots': 1, 'profile_history': 1, 'poll_seconds': 0.01,
            'report_seconds': 0.01, 'sample_seconds': 0.01,
            'remote_connect_seconds': 1, 'remote_mem_gb': 0.01,
            'remote_prepare_seconds': 0.01, 'remote_lost_seconds': 1,
            'remote_retry_seconds': 0.01, 'remote_heartbeat_seconds': 0.01,
            'remote_cache_days': 1, 'remote_gap_hours': 0}
BRAKE_PAIRS = (('brake_io_low', 'brake_io_high'), ('brake_cpu_low', 'brake_cpu_high'))
# A test command whose output has not grown for this long is stopped the same way (#482: a
# hung bun worker once held a suite for hours); SUITE_GATE_SILENCE_SECONDS overrides it.
SILENCE_LIMIT_SECONDS = 900.0


def config_path():
    if os.environ.get('SUITE_GATE_CONFIG'):
        return Path(os.environ['SUITE_GATE_CONFIG'])
    base = os.environ.get('XDG_CONFIG_HOME') or str(Path.home() / '.config')
    return Path(base) / 'suite-gate/config.json'


def load_config():
    config = dict(DEFAULTS, hosts=[])
    path = config_path()
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return config
    except (OSError, ValueError) as exc:
        warn_once(f'ignoring unreadable config {path}: {exc}')
        return config
    if not isinstance(data, dict):
        warn_once(f'ignoring config {path}: expected a JSON object')
        return config
    for key, default in DEFAULTS.items():
        if key not in data:
            continue
        value = data[key]
        try:
            number = isinstance(value, (int, float)) and not isinstance(value, bool) \
                and math.isfinite(value) \
                and (not isinstance(default, int) or float(value).is_integer())
        except OverflowError:  # an integer too large for a float
            number = False
        if number and value >= MINIMUMS.get(key, 0):
            config[key] = type(default)(value)
        else:
            warn_once(f'config {key}={json.dumps(value)} is not usable; using {default}')
    for low, high in BRAKE_PAIRS:
        if config[low] > config[high]:
            warn_once(f'config {low} ({config[low]}) is above {high} ({config[high]}); '
                      f'using {DEFAULTS[low]} and {DEFAULTS[high]}')
            config[low], config[high] = DEFAULTS[low], DEFAULTS[high]
    config['hosts'] = remote_hosts(data.get('hosts'))
    return config


# A host name ssh reads as a Host alias, never as an option or a second argument.
HOST_NAME = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.@:%+-]*')
ENV_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')


def remote_hosts(value):
    if value is None:
        return []
    if not isinstance(value, list):
        warn_once(f'config hosts={json.dumps(value)} is not a list; no other host is used')
        return []
    hosts = []
    for i, item in enumerate(value):
        entry = {'host': item, 'max_runs': 1, 'env': {}, LOCAL_ONLY_KEY: []} \
            if isinstance(item, str) else ({'host': item.get('host'), 'max_runs': item.get('max_runs', 1),
                 'env': item.get('env', {}), LOCAL_ONLY_KEY: item.get(LOCAL_ONLY_KEY, [])}
                if isinstance(item, dict) else None)
        ok = entry is not None and isinstance(entry['host'], str) \
            and HOST_NAME.fullmatch(entry['host']) is not None \
            and isinstance(entry['max_runs'], int) and not isinstance(entry['max_runs'], bool) \
            and entry['max_runs'] >= 1 and isinstance(entry['env'], dict) \
            and all(isinstance(k, str) and ENV_NAME.fullmatch(k) and isinstance(v, str)
                    for k, v in entry['env'].items()) \
            and isinstance(entry[LOCAL_ONLY_KEY], list) \
            and all(isinstance(g, str) and g for g in entry[LOCAL_ONLY_KEY])
        if not ok:
            warn_once(f'config hosts[{i}]={json.dumps(item)} is not usable (expected an ssh '
                      'host name or {"host": <name>, "max_runs": <1 or more>, "env": '
                      '{<NAME>: <text>}, "local_only": [<path glob>]}); that item is not used')
        elif all(h['host'] != entry['host'] for h in hosts):
            hosts.append(entry)
    return hosts


SUITE_KEYS = {'name', 'cwd', 'command', 'affected_command', 'affected_cwd', 'derive_affected', 'hook_patterns',
              'derive_hook', 'depends_on', 'local_only', 'container', 'remote_needs', 'time_limit_minutes'}
# NAME=value words before a command; the hook compares commands without them.
ASSIGNMENTS = re.compile(r"""\s*(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)*""")


def parse_registry(text):
    """The registry in this text, in the version 1 shape. ValueError when it is not JSON; a
    registry that cannot be understood is returned with `config_error`, which every reader of
    suites, map or release flow raises."""
    data = json.loads(text)
    if not isinstance(data, dict):
        return data
    version, suites = data.get('version', 1), data.get('suites')
    try:
        if type(version) is not int or version not in (1, 2):
            raise ValueError(f'version {json.dumps(version)} is not supported (1 or 2)')
        if version == 2:
            return _from_v2(data)
        if isinstance(suites, list) and any(isinstance(s, dict) for s in suites):
            raise ValueError('suites defines suites, which needs "version": 2')
        return data
    except ValueError as exc:
        kept = {k: data[k] for k in ('version', 'integration_branch', 'release_flow') if k in data}
        return dict(kept, suites=_salvaged_patterns(data), config_error=(
            f'{REGISTRY_NAME}: {exc}. Until it is fixed, the hook blocks what it can still read there and '
            'every known test runner'))


def _salvaged_patterns(data):
    """The hook patterns still readable in a registry with an error, so that one bad entry does not
    open the way for the commands the others guard. An entry without a command may have it under a
    misspelled key."""
    found = []
    for key in ('suites', 'full_suites'):
        for suite in data[key] if isinstance(data.get(key), list) else []:
            if isinstance(suite, str):
                found.append(suite)
            if not isinstance(suite, dict):
                continue
            commands = ([suite['command']] if 'command' in suite else
                        [v for k, v in suite.items() if k not in SUITE_KEYS])
            if suite.get('derive_hook') is not False:
                found += [p for c in commands if isinstance(c, str) and c.strip() for p in derived_patterns(c)]
            extra = suite.get('hook_patterns')
            found += [p for p in (extra if isinstance(extra, list) else [extra]) if isinstance(p, str)]
    return list(dict.fromkeys(p for p in found if p.strip()))


def check_registry(registry):
    if registry.get('config_error'):
        raise ValueError(registry['config_error'])


def derived_patterns(command):
    """The hook patterns that catch this full-suite command: alone, behind a launcher, or named by
    its path. None begins inside a word, so `npm test` does not catch `pnpm test`. The first keeps
    its first word readable, so `bash -c '<body>'` is compared by its body."""
    text = re.sub(r'[*?[]', r'[\g<0>]', command.strip()[ASSIGNMENTS.match(command.strip()).end():])
    return [text, '* ' + text, '*/' + text]


def _from_v2(data):
    for key in ('full_suites', 'heavy', 'remote_checks'):
        if key in data:
            raise ValueError(f'{key} is not part of version 2; define each suite once under suites')
    suites, affected = data.get('suites'), data.get('affected', {})
    if not isinstance(suites, list) or not suites:
        raise ValueError('suites must list {"cwd": "<dir>", "command": "..."} entries')
    if not isinstance(affected, dict) or not isinstance(affected.get('commands', {}), dict):
        raise ValueError('affected and affected.commands must be objects')
    commands = {dir_key(d): text for d, text in affected.get('commands', {}).items()}
    patterns, full, derive, needs, limits = [], [], [], {}, {}
    for i, suite in enumerate(suites):
        where = f'suites[{i}]'
        _check_suite(suite, where)
        cwd = dir_key(suite.get('cwd', '.'))
        if suite.get('derive_hook', True):
            patterns += derived_patterns(suite['command'])
        patterns += suite.get('hook_patterns', [])
        full.append({'cwd': suite.get('cwd', '.'), **{k: suite[k] for k in (
            'command', 'depends_on', 'local_only', 'container') if k in suite}})
        if 'affected_command' in suite:
            directory = dir_key(suite.get('affected_cwd', cwd))
            if directory in commands:
                raise ValueError(f'{where}: another affected command already runs in {directory}')
            commands[directory] = suite['affected_command']
        elif suite.get('derive_affected', True):
            derive.append({'cwd': cwd, 'command': suite['command']})
        needs.setdefault(cwd, []).extend(suite.get('remote_needs', []))
        if 'time_limit_minutes' in suite and limits.setdefault(
                cwd, suite['time_limit_minutes']) != suite['time_limit_minutes']:
            raise ValueError(f'{where}: suites in {cwd} have different time_limit_minutes')
    result = dict(data, full_suites=full, suites=list(dict.fromkeys(patterns)))
    if commands:
        result['affected'] = dict(affected, commands=commands)
    if derive:
        result[DERIVE_KEY] = derive  # read_map() works these out: no other reader needs them
    _add_needs(result, {cwd: listed for cwd, listed in needs.items() if listed})
    _add_limits(result, limits)
    release = data.get('release_flow')
    if isinstance(release, dict) and 'integration' not in release and 'integration_branch' in data:
        result['release_flow'] = dict(release, integration=data['integration_branch'])
    return result


DERIVE_KEY = 'derive_affected'  # version 2 suites without an affected_command, in the parsed registry


def _with_derived(commands, suites):
    """The affected commands plus those that follow from a suite's own command. A directory with a
    command of its own keeps it, and one whose suites suggest different commands gets none."""
    from .shell import affected_template
    found = {}
    for suite in suites:
        if derived := affected_template(suite['command']):
            folder, template = derived
            found.setdefault(dir_key(os.path.join(suite['cwd'], folder)), set()).add(template)
    taken = {dir_key(directory) for directory in commands}
    return {**commands, **{d: next(iter(t)) for d, t in found.items() if d not in taken and len(t) == 1}}


def _check_suite(suite, where):
    if not isinstance(suite, dict):
        raise ValueError(f'{where} must be {{"cwd": "<dir>", "command": "..."}}')
    if unknown := sorted(set(suite) - SUITE_KEYS):
        raise ValueError(f'{where} has unknown keys: {", ".join(unknown)}')
    for key in ('name', 'cwd', 'command', 'affected_command', 'affected_cwd'):
        if key in suite and (not isinstance(suite[key], str) or not suite[key].strip()):
            raise ValueError(f'{where}.{key} must be a non-empty string')
    if 'command' not in suite:
        raise ValueError(f'{where}.command is missing')
    if '{tests}' not in suite.get('affected_command', '{tests}'):
        raise ValueError(f'{where}.affected_command must contain {{tests}}')
    if 'affected_cwd' in suite and 'affected_command' not in suite:
        raise ValueError(f'{where}.affected_cwd needs affected_command')
    for key in ('hook_patterns', 'depends_on'):
        if key in suite:
            string_list(suite[key], f'{where}.{key}')
    for key in ('derive_hook', 'derive_affected', LOCAL_ONLY_KEY, 'container'):
        if not isinstance(suite.get(key, True), bool):
            raise ValueError(f'{where}.{key} must be true or false')
    if not isinstance(suite.get(REMOTE_NEEDS_KEY, []), list):
        raise ValueError(f'{where}.{REMOTE_NEEDS_KEY} must be a list')
    limit = suite.get('time_limit_minutes', 1)
    if isinstance(limit, bool) or not isinstance(limit, (int, float)) or not 0 < limit < math.inf:
        raise ValueError(f'{where}.time_limit_minutes must be minutes above 0')


def _add_needs(result, needs):
    if not needs:
        return
    top = result.get(REMOTE_NEEDS_KEY, {})
    if not isinstance(top, dict) or not all(isinstance(listed, list) for listed in top.values()):
        raise ValueError(f'{REMOTE_NEEDS_KEY} must map directories to lists')
    merged = dict(top)
    for cwd, listed in needs.items():
        merged[cwd] = [*merged.get(cwd, []), *listed]
    result[REMOTE_NEEDS_KEY] = merged


def _add_limits(result, limits):
    if not limits:
        return
    top = result.get('time_limit_minutes', {})
    merged = {k if k == '*' else dir_key(k): v for k, v in top.items()} if isinstance(top, dict) else {'*': top}
    for cwd, minutes in limits.items():
        if merged.setdefault(cwd, minutes) != minutes:
            raise ValueError(f'time_limit_minutes for {cwd} is set twice with different values')
    result['time_limit_minutes'] = merged


def warn_registry(root, data):
    """What loading a project's registry reports once: an unusable or outdated setting, and too
    many map files."""
    if data.get('config_error'):
        warn_once(data['config_error'])
    affected = data.get('affected')
    if data.get('release_flow') is not None and isinstance(affected, dict) and 'full_suite_share' in affected:
        warn_once('affected.full_suite_share is deprecated and ignored with release_flow (affected never '
                  f'starts a full suite there); remove it from {REGISTRY_NAME}')
    count = len(map_files(root))
    if count > MAP_FILES_LIMIT:
        warn_once(f'{MAP_DIR} has {count} map files (more than {MAP_FILES_LIMIT}); merge them by area with '
                  '`suite-gate.py compact-map`')


def map_files(root):
    return sorted((root / MAP_DIR).glob('*.json'))


def load_registry(cwd):
    """The project registry (repo root `.suite-gate.json`) as a dict, or None."""
    root = repo_root(Path(cwd))
    if root is None:
        return None
    path = root / REGISTRY_NAME
    try:
        data = parse_registry(path.read_text())
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        warn(f'ignoring unreadable registry {path}: {exc}')
        return None
    if not isinstance(data, dict):
        return None
    try:
        add_map_files(root, data)
    except (OSError, ValueError) as exc:
        # Still a mapped project: hook and run keep their rules, affected stops on this.
        data['map_error'] = str(exc)
    warn_registry(root, data)
    return data


def add_map_files(root, data):
    for path in map_files(root):
        try:
            rules = json.loads(path.read_text()).get('map')
        except AttributeError:
            rules = None
        except ValueError as exc:
            raise ValueError(f'{path}: {exc}') from None
        affected = data.setdefault('affected', {})
        if not isinstance(rules, list) or not isinstance(affected, dict) \
                or not isinstance(affected.setdefault('map', []), list):
            raise ValueError(f'{path} must be {{"map": [...]}} and affected.map a list')
        for i, rule in enumerate(rules):
            if not isinstance(rule, dict):
                raise ValueError(f'{path}: map[{i}] must be {{"paths": [...], "tests": [...]}}')
            string_list(rule.get('paths'), f'{path}: map[{i}].paths', allow_empty=False)
            string_list(rule.get('tests'), f'{path}: map[{i}].tests')
        affected['map'].extend(rules)


def include_patterns(registry):
    return [p for p in registry.get('fingerprint_include') or [] if isinstance(p, str)]


# registry: {"<dir>": [{"check": "<shell check>", "install": "<shell install>"}, ...]}
REMOTE_NEEDS_KEY = 'remote_needs'


def _applies_to(directory, rel):
    where = dir_key(directory) if isinstance(directory, str) else None
    return where is not None and (where in ('', '.') or rel == where
                                  or rel.startswith(where + '/'))


# An install command the gate will not run: it never adds sudo nor gives a password, and an
# install that asks for admin rights is dropped (its check stays).
ADMIN_INSTALL = re.compile(r'(?<![\w.-])sudo(?![\w.-])|(?<![\w.-])su\s')


LOCAL_ONLY_KEY = 'local_only'  # registry: {"paths": [<glob>], "commands": [<pattern>]}


def read_local_only(registry):
    check_registry(registry)
    marks = registry.get(LOCAL_ONLY_KEY, {})
    if not isinstance(marks, dict) or set(marks) - {'paths', 'commands'}:
        raise ValueError(f'{LOCAL_ONLY_KEY} must be {{"paths": [...], "commands": [...]}}')
    paths = string_list(marks.get('paths', []), f'{LOCAL_ONLY_KEY}.paths')
    commands = string_list(marks.get('commands', []), f'{LOCAL_ONLY_KEY}.commands')
    suites = registry.get('full_suites')
    flagged = []
    for i, suite in enumerate(suites if isinstance(suites, list) else []):
        flag = suite.get(LOCAL_ONLY_KEY, False) if isinstance(suite, dict) else False
        if not isinstance(flag, bool):
            raise ValueError(f'full_suites[{i}].{LOCAL_ONLY_KEY} must be true or false')
        if flag:
            flagged.append({'command': str(suite.get('command', '')).strip(),
                            'cwd': dir_key(str(suite.get('cwd', '.')))})
    return paths, commands, flagged


def _registered_suites(registry):
    suites = registry.get('full_suites')
    return [{'command': s['command'].strip(), 'cwd': dir_key(s.get('cwd', '.'))}
            for s in (suites if isinstance(suites, list) else [])
            if isinstance(s, dict) and isinstance(s.get('command'), str)
            and isinstance(s.get('cwd', '.'), str)]


def suite_dirs(registry):
    suites = registry.get('full_suites')
    return [{'cwd': dir_key(s.get('cwd', '.'))} for s in (suites if isinstance(suites, list)
                                                           else [])
            if isinstance(s, dict) and isinstance(s.get('cwd', '.'), str)]


def affected_text(root, commands, directory, tests):
    rel = [t if directory == '.' else t[len(directory) + 1:] for t in tests]
    text = commands[directory].replace('{tests}', ' '.join(map(shlex.quote, rel)))
    return text, root if directory == '.' else root / directory


def dir_relative(test, directory):
    return test if directory == '.' else os.path.relpath(test, directory)


# Dependencies a suite directory gets installed in a fresh checkout, by the lockfile it holds.
# The first lockfile found decides, so a directory with a bun lockfile is never `npm ci`ed.
PREPARE_STEPS = (('bun.lock', ['bun', 'install', '--frozen-lockfile']),
                 ('bun.lockb', ['bun', 'install', '--frozen-lockfile']), ('package-lock.json', ['npm', 'ci']))


def is_mapped(registry):
    if isinstance(registry, dict) and (registry.get('map_error') or registry.get('config_error')):
        return True
    affected = registry.get('affected') if isinstance(registry, dict) else None
    return isinstance(affected, dict) and bool(affected.get('map'))


def read_map(registry):
    """The checked affected-test map: commands by directory, rules, shared paths, full
    suites and the integration branch. ValueError names the bad field."""
    check_registry(registry)
    if registry.get('map_error'):
        raise ValueError(registry['map_error'])
    affected = registry['affected']
    commands = affected.get('commands')
    if registry.get(DERIVE_KEY) and registry.get('version') == 2:
        commands = _with_derived(commands or {}, registry[DERIVE_KEY])
    if not isinstance(commands, dict) or not commands:
        raise ValueError('affected.commands must map directories to command templates'
                         + (' (none follows from a suite command either: give the suites affected_command)'
                            if registry.get('version') == 2 else ''))
    for directory, template in commands.items():
        if not isinstance(template, str) or '{tests}' not in template:
            raise ValueError(f'affected.commands["{directory}"] must be a string with {{tests}}')
    rules = affected['map']
    if not isinstance(rules, list) or not all(isinstance(r, dict) for r in rules):
        raise ValueError('affected.map must be a list of {"paths": [...], "tests": [...]}')
    for i, rule in enumerate(rules):
        string_list(rule.get('paths'), f'affected.map[{i}].paths', allow_empty=False)
        string_list(rule.get('tests'), f'affected.map[{i}].tests')
    shared = string_list(affected.get('shared', []), 'affected.shared')
    checks = affected.get('checks', [])
    if not isinstance(checks, list) or not all(
            isinstance(c, dict) and isinstance(c.get('command'), str) and c['command'].strip()
            and isinstance(c.get('cwd', '.'), str) for c in checks):
        raise ValueError('affected.checks must list {"paths": [...], "command": "...", '
                         '"cwd": "<dir>"} entries')
    for i, check in enumerate(checks):
        string_list(check.get('paths'), f'affected.checks[{i}].paths', allow_empty=False)
    # Ignored with release_flow (warn_registry says so).
    share = affected.get('full_suite_share') if registry.get('release_flow') is None else None
    if share is not None and (isinstance(share, bool) or not isinstance(share, (int, float))
                              or not 0 < share <= 1):
        raise ValueError('affected.full_suite_share must be a number above 0 and at most 1')
    suites = read_full_suites(registry)
    branch = registry.get('integration_branch')
    if branch is not None and (not isinstance(branch, str) or not branch):
        raise ValueError('integration_branch must be a branch name')
    release = read_release_flow(registry)
    core = affected.get('core')
    if release is not None:
        if not core:
            raise ValueError(CORE_MISSING)
        string_list(core, 'affected.core', allow_empty=False)
    return {'commands': {dir_key(k): v for k, v in commands.items()}, 'rules': rules,
            'release': release, 'core': core if release is not None else [],
            'shared': shared, 'branch': branch, 'suites': suites, 'share': share,
            'checks': [dict(c, cwd=dir_key(c.get('cwd', '.'))) for c in checks]}


CORE_MISSING = ('release_flow is set but affected.core lists no core tests: add the test files '
                '(or globs) that run on every change to affected.core in ' + REGISTRY_NAME)


def read_release_flow(registry):
    """The registry's release_flow branches, or None. ValueError when bad."""
    check_registry(registry)
    release = registry.get('release_flow')
    if release is None:
        return None
    names = ('integration', 'preview', 'production')
    if not isinstance(release, dict) or not all(
            isinstance(release.get(n), str) and release[n] for n in names):
        raise ValueError('release_flow must name the branches: {"integration": "...", '
                         '"preview": "...", "production": "..."}')
    if release['integration'] != registry.get('integration_branch'):
        raise ValueError('release_flow.integration must equal integration_branch')
    return release


def read_full_suites(registry):
    """The registry's full suites as [{command, cwd}], plus depends_on where declared.
    ValueError when missing or bad."""
    check_registry(registry)
    suites = registry.get('full_suites')
    if not isinstance(suites, list) or not suites or not all(
            isinstance(s, dict) and isinstance(s.get('command'), str) and s['command'].strip()
            and isinstance(s.get('cwd', '.'), str) for s in suites):
        raise ValueError('full_suites must list {"command": "...", "cwd": "<dir>"} entries')
    for i, suite in enumerate(suites):
        if 'depends_on' in suite:
            string_list(suite['depends_on'], f'full_suites[{i}].depends_on')
    return [dict({'command': s['command'].strip(), 'cwd': dir_key(s.get('cwd', '.'))},
                 **({'depends_on': s['depends_on']} if 'depends_on' in s else {}))
            for s in suites]


def suite_cwd(root, suite):
    return root if suite['cwd'] == '.' else root / suite['cwd']


def base_registry(root, base):
    result = git(['show', f'{base}:{REGISTRY_NAME}'], root)
    try:
        return parse_registry(result.stdout) if result.returncode == 0 else None
    except ValueError:
        return None


def command_dir(test, commands):
    found = [d for d in commands if d == '.' or test.startswith(d + '/')]
    return max(found, key=len) if found else None


def owning_dir(suites, path):
    found = [s['cwd'] for s in suites
             if s['cwd'] == '.' or path == s['cwd'] or path.startswith(s['cwd'] + '/')]
    return max(found, key=lambda cwd: -1 if cwd == '.' else len(cwd)) if found else None


def is_registered_suite(cwd, rel, command):
    try:
        suites = read_full_suites(load_registry(cwd) or {})
    except ValueError:
        return False
    return any(s['cwd'] == rel and s['command'] == command for s in suites)


def silence_limit():
    try:
        value = float(os.environ.get('SUITE_GATE_SILENCE_SECONDS', SILENCE_LIMIT_SECONDS))
    except ValueError:
        value = 0
    return value if math.isfinite(value) and value > 0 else SILENCE_LIMIT_SECONDS


def remote_needs(registry, rel):
    """The checks (and installs) the registry's remote_needs lists for the directory rel."""
    if 'remote_checks' in (registry or {}):
        warn_once(f'{REGISTRY_NAME}: remote_checks is no longer read; move its checks to {REMOTE_NEEDS_KEY}')
    found, needs = (registry or {}).get(REMOTE_NEEDS_KEY), []
    if found is None:
        return needs
    if not isinstance(found, dict):
        warn_once(f'{REGISTRY_NAME}: {REMOTE_NEEDS_KEY} is not an object of directories; ignored')
        return needs
    for directory, listed in found.items():
        if not isinstance(listed, list):
            warn_once(f'{REGISTRY_NAME}: {REMOTE_NEEDS_KEY}[{json.dumps(directory)}] is not a list; '
                      'ignored')
            continue
        applies = _applies_to(directory, rel)
        for item in listed:
            if isinstance(item, str):
                item = {'check': item}
            check, install = (item.get('check'), item.get('install')) \
                if isinstance(item, dict) else (None, None)
            if not isinstance(check, str) or not check.strip() \
                    or not (install is None or isinstance(install, str)):
                warn_once(f'{REGISTRY_NAME}: {REMOTE_NEEDS_KEY}[{json.dumps(directory)}] item '
                          f'{json.dumps(item)} is not usable (expected {{"check": '
                          '<shell>, "install": <shell, optional>}); ignored')
                continue
            if install is not None and not install.strip():
                install = None
            if install is not None and ADMIN_INSTALL.search(install):
                warn_once(f'{REGISTRY_NAME}: the install for the check `{check}` uses sudo '
                          'or su; the gate never installs with admin rights, so it is '
                          'dropped and only the check is kept')
                install = None
            if applies:
                needs.append({'check': check, 'install': install})
    return needs
