"""The host config and the project registry (.suite-gate.json with .suite-gate.d), read and checked."""

import json
import math
import os
import re
import shlex
from pathlib import Path

from .common import dir_key, git, repo_root, string_list, warn, warn_once

REGISTRY_NAME = '.suite-gate.json'
MAP_DIR = '.suite-gate.d'  # more affected.map rules, one file per topic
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


def load_registry(cwd):
    """The project registry (repo root `.suite-gate.json`) as a dict, or None."""
    root = repo_root(Path(cwd))
    if root is None:
        return None
    path = root / REGISTRY_NAME
    try:
        data = json.loads(path.read_text())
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
    return data


def add_map_files(root, data):
    for path in sorted((root / MAP_DIR).glob('*.json')):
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
    if isinstance(registry, dict) and registry.get('map_error'):
        return True
    affected = registry.get('affected') if isinstance(registry, dict) else None
    return isinstance(affected, dict) and bool(affected.get('map'))


def read_map(registry):
    """The checked affected-test map: commands by directory, rules, shared paths, full
    suites and the integration branch. ValueError names the bad field."""
    if registry.get('map_error'):
        raise ValueError(registry['map_error'])
    affected = registry['affected']
    commands = affected.get('commands')
    if not isinstance(commands, dict) or not commands:
        raise ValueError('affected.commands must map directories to command templates')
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
    share = affected.get('full_suite_share')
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
        return json.loads(result.stdout) if result.returncode == 0 else None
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
