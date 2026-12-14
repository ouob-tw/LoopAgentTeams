"""Board dependencies retained from the original lat-preauth.py."""
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tomllib
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from _lat_common import shared_lat_dir, write_text_atomic
from lat_decision_status import read_decision_status
ACTIONS = {'merge': 'merge into the integration branch', 'push': 'push to the remote',
           'deploy-test': 'deploy to the test environment',
           'deploy-prod': 'deploy to production',
           'install-host': "update the host's installed skills and hooks",
           'appearance': 'change only how an existing screen looks'}
STANDING_ACTIONS = ('appearance',)
STANDING_KEYS = ('allow', 'source', 'hours', 'timezone')
ALWAYS_ASK = {'change-acceptance': 'changing or cutting confirmed acceptance criteria',
              'spend': 'spending money or account quota',
              'delete-user-data': "deleting the user's data or shredding it",
              'new-ticket': 'opening new tickets that widen the work'}
ACTION_KEYS = {'allow': bool, 'branches': list, 'target': str, 'rollback': str, 'runbook': str,
               'source': str, 'hours': str, 'timezone': str}
PROJECT_ONLY_KEYS = ('target', 'rollback', 'runbook')
ADVISOR_KEYS = {'extended': bool, 'may_settle': list, 'must_ask': list, 'source': str}
UNATTENDED_KEYS = {'mode': str, 'ticket_confirmation': bool, 'assume_defaults': bool,
                   'prototype_decide': bool, 'max_hours': int, 'source': str}
UNATTENDED_MODES = ('manual', 'unattended', 'follow-global')
TOP_KEYS = {'version', 'actions', 'advisor', 'integration_branch', 'unattended'}
VERSION = 1
BRANCH_ACTIONS = ('merge', 'push')
DEPLOY_ACTIONS = ('deploy-test', 'deploy-prod')
MAIN_CHECKOUT_ACTIONS = (*DEPLOY_ACTIONS, 'install-host')
GATE_ACTIONS = ('push', *MAIN_CHECKOUT_ACTIONS)
NEEDS_GIT = (*BRANCH_ACTIONS, *MAIN_CHECKOUT_ACTIONS)  # always ask outside a Git repository
SUITE_GATE = Path(__file__).resolve().parents[2] / 'three-tier-testing/scripts/suite-gate.py'
if not SUITE_GATE.is_file():
    SUITE_GATE = SUITE_GATE.parents[2] / 'three-tier-testing2/scripts/suite-gate.py'
REVIEW_SIZE = Path(__file__).resolve().parent / 'review-size.py'
ISSUE_REF = re.compile(r'(?<![\w&/])(?:([\w.-]+/[\w.-]+))?#(\d+)\b')
TRACKER_DOC = 'docs/agents/issue-tracker.md'
TRACKER_REPO = re.compile(r'gh issue\b[^`\n]*?(?<!\S)-R\s+([\w.-]+/[\w.-]+)')
SESSION_ENVS = ('CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID')
HUMAN_ANSWERED = ('answered', 'approved')
ANSWER_HEADINGS = ('答覆', '真人答覆')
MUST_ASK_WORDS = ('spend', 'delete-user-data')
SETTLEABLE_WORDS = ('change-acceptance', 'new-ticket', 'scope-expansion')
DECISION_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')
HOURS = re.compile(r'((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)')
ADVISOR_LISTS = ('may_settle', 'must_ask')
BOARD_WRITES = 'preauth-writes.jsonl'
DEPLOY_HISTORY = 'deploy-history.jsonl'
HOLDS = 'preauth-holds.json'
FULL_SHA = re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')


@dataclass
class Layer:
    name: str
    location: str
    data: dict = field(default_factory=dict)
    present: bool = False
    note: str = ''  # why the layer does not apply, when it does not
    sha256: str = ''  # of the bytes `data` was parsed from; a missing file hashes as empty
    problems: list = field(default_factory=list)


def git(workspace, *args):
    result = subprocess.run(['git', '-C', str(workspace), *args], capture_output=True,
                            text=True, timeout=30)
    return result.stdout.strip() if result.returncode == 0 else None


def locate_project(workspace):
    """(project folder, Git top level or None) for `workspace`. The project folder is the one
    whose .lat holds the project layer and the session records: the Git top level, or, where
    Git cannot answer, the folder itself, which is where shared_lat_dir puts a non-Git
    controller's .lat; (None, None) when `workspace` is not a folder.

    lat-session activates only a folder with a `.git` entry of its own, so a non-Git controller
    folder (for example one with an empty `.git` directory) has one Git cannot read. That folder
    is its own project. A `.git` file there (a linked worktree Git cannot read) or a `.git`
    only in a parent folder is refused, so a broken Git never makes a worktree's or a
    subfolder's .lat count as the project's."""
    workspace = Path(workspace)
    top = git(workspace, 'rev-parse', '--show-toplevel')
    if top:
        return Path(top), Path(top)
    if not workspace.is_dir():
        return None, None
    folder = workspace.resolve()
    if (folder / '.git').is_file():
        raise Refused(f'{workspace} has a .git file but Git could not read it; fix Git there '
                      'first')
    if not (folder / '.git').exists():
        owner = next((parent for parent in folder.parents if (parent / '.git').exists()), None)
        if owner:
            raise Refused(f'{workspace} is inside {owner}, which has a .git that Git could not '
                          f'read; use {owner} itself or fix Git there first')
    return folder, None


def project_folder(workspace):
    """The project folder of `workspace` (locate_project), refused when there is none."""
    root = locate_project(workspace)[0] if workspace else None
    if root is None:
        raise Refused(f'{workspace or "no workspace"} is not a folder')
    return root


def current_time():
    return datetime.now(timezone.utc)


def global_path():
    base = os.environ.get('XDG_CONFIG_HOME') or str(Path.home() / '.config')
    return Path(base) / 'lat' / 'preauth.toml'


def validate(data, where):
    """Problems with one layer's settings; an empty list means every key is known."""
    problems = []
    for key in data.keys() - TOP_KEYS:
        problems.append(f'{where}: unknown key `{key}`')
    if 'version' in data and (type(data['version']) is not int or data['version'] != VERSION):
        problems.append(f'{where}: version must be {VERSION}')
    if 'integration_branch' in data and (not isinstance(data['integration_branch'], str)
                                         or not data['integration_branch'].strip()):
        problems.append(f'{where}: integration_branch must be a branch name')
    actions = data.get('actions', {})
    if not isinstance(actions, dict):
        return [*problems, f'{where}: [actions] must be a table']
    for name, section in actions.items():
        if name in ALWAYS_ASK:
            problems.append(f'{where}: [actions.{name}] is never pre-authorized '
                            f'({ALWAYS_ASK[name]})')
        elif name not in ACTIONS:
            problems.append(f'{where}: unknown action [actions.{name}]')
        else:
            problems += section_problems(section, ACTION_KEYS, f'{where} [actions.{name}]')
            if name in STANDING_ACTIONS and isinstance(section, dict):
                problems += [f'{where} [actions.{name}]: `{key}` is not for {name}; it takes '
                             f'only {", ".join(STANDING_KEYS)}'
                             for key in section.keys() - set(STANDING_KEYS) if key in ACTION_KEYS]
            problems += window_problems(section, f'{where} [actions.{name}]')
    if 'advisor' in data:
        problems += section_problems(data['advisor'], ADVISOR_KEYS, f'{where} [advisor]')
    if 'unattended' in data:
        problems += unattended_problems(data['unattended'], f'{where} [unattended]')
    return problems


def unattended_problems(section, where):
    problems = section_problems(section, UNATTENDED_KEYS, where)
    if not isinstance(section, dict):
        return problems
    mode = section.get('mode')
    if isinstance(mode, str) and mode not in UNATTENDED_MODES:
        problems.append(f'{where}: `mode` must be one of {", ".join(UNATTENDED_MODES)}')
    hours = section.get('max_hours')
    if type(hours) is bool or (isinstance(hours, int) and hours <= 0):
        problems.append(f'{where}: `max_hours` must be a whole number of hours above 0')
    return problems


def section_problems(section, keys, where):
    if not isinstance(section, dict):
        return [f'{where}: must be a table']
    problems = []
    for key, value in section.items():
        kind = keys.get(key)
        if kind is None:
            problems.append(f'{where}: unknown key `{key}`')
        elif not isinstance(value, kind) or (
                kind is list and not all(isinstance(item, str) for item in value)):
            expected = {bool: 'true or false', list: 'a list of strings', str: 'a string',
                        int: 'a whole number'}[kind]
            problems.append(f'{where}: `{key}` must be {expected}')
    return problems


def content_hash(content):
    return hashlib.sha256(content or b'').hexdigest()


def known_zone(name):
    if name == 'localtime':  # the host's zone, not one written explicitly
        return False
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return False
    return True


def window_problems(section, where):
    """Problems with the time window keys one layer writes; a key the layer leaves out may come
    from another layer (window_gaps)."""
    if not isinstance(section, dict):
        return []
    problems = []
    hours, zone = section.get('hours'), section.get('timezone')
    if isinstance(hours, str):
        found = HOURS.fullmatch(hours)
        if not found or found[1] == found[2]:
            problems.append(f'{where}: `hours` must be "HH:MM-HH:MM" (24-hour) with different '
                            f'start and end, not {json.dumps(hours)}')
    if isinstance(zone, str) and not known_zone(zone):
        problems.append(f'{where}: `timezone` must be a time zone name such as "Asia/Taipei", '
                        f'not {json.dumps(zone)}')
    return problems


def in_window(hours, moment):
    """Whether the local time is in `hours`, start included and end excluded; a start later
    than the end runs across midnight."""
    start, end = hours.split('-')
    now = moment.strftime('%H:%M')
    return start <= now < end if start < end else now >= start or now < end


def file_layer(name, path):
    layer = Layer(name, str(path), sha256=content_hash(None))
    try:
        content = path.read_bytes()
        layer.sha256 = content_hash(content)
        text = content.decode('utf-8')
    except FileNotFoundError:
        layer.note = 'no file'
        return layer, []
    except (OSError, UnicodeDecodeError) as error:
        return layer, [f'{name} layer {path}: unreadable ({error})']
    layer.present = True
    try:
        layer.data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        layer.data = {}
        return layer, [f'{name} layer {path}: malformed TOML ({error})']
    return layer, validate(layer.data, f'{name} layer {path}')


def load_layers(workspace):
    """([project layer, global layer], problems, Git top or None, project folder or None).
    Problems make every check ask. Outside Git the project layer is the folder's own
    .lat/preauth.toml (see locate_project); Git top stays None there, so nothing that needs Git
    can pass."""
    try:
        root, top = locate_project(workspace) if workspace else (None, None)
        problems = []
    except Refused as error:
        root, top, problems = None, None, [f'project layer: {error}']
    if root is None:
        project = Layer('project', '(no project folder)',
                        note=problems[0] if problems else 'no project folder')
    else:
        project, problems = file_layer('project', shared_lat_dir(root) / 'preauth.toml')
    global_layer, more = file_layer('global', global_path())
    project.problems, global_layer.problems = problems, more
    layers = [project, global_layer]
    return layers, problems + more + window_gaps(layers), top, root


def section(layer, path):
    value = layer.data
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value if isinstance(value, dict) else None


def resolve(layers, path, keys):
    """{key: (value, layer name, layer's source)} taking each key from the narrowest layer."""
    effective = {}
    for key in keys:
        if key == 'source':
            continue
        for layer in layers:
            values = section(layer, path) if layer.present else None
            if values is not None and key in values:
                effective[key] = (values[key], layer.name, values.get('source'))
                break
    return effective


def action_settings(layers, action):
    """Effective keys of one action. Only the project knows what its environments are and how
    to roll them back, so `target`, `rollback` and `runbook` come from the project layer
    alone."""
    effective = resolve(layers, ('actions', action), ACTION_KEYS)
    project = section(layers[0], ('actions', action)) if layers[0].present else None
    for key in PROJECT_ONLY_KEYS:
        effective.pop(key, None)
        if project and key in project:
            effective[key] = (project[key], 'project', project.get('source'))
    return effective


def advisor_settings(layers):
    """Effective [advisor] keys. What advisors may settle is the user's own call across
    projects, so only the global layer counts."""
    return resolve(layers[1:], ('advisor',), ADVISOR_KEYS)


def window_gaps(layers):
    """Once the layers are merged, an action's window needs both `hours` and `timezone`."""
    problems = []
    for action in ACTIONS:
        effective = action_settings(layers, action)
        for key, other in (('hours', 'timezone'), ('timezone', 'hours')):
            if key in effective and other not in effective:
                problems.append(f'[actions.{action}]: `{key}` is set but no layer sets `{other}`')
    return problems


def origin(name, source):
    return f'{name}' + (f' (source {source})' if source else '')


def describe(key, value, name, source, path):
    return f'{key}={json.dumps(value, ensure_ascii=False)} from {origin(name, source)} [{path}]'


def main_checkout_problems(top, branch):
    """Deploy and install run only in the main checkout at the integration branch's tip.
    Each problem is a (kind, reason) pair; the kinds are REASON_KINDS."""
    if top is None:
        return [('error', 'not in a Git repository')]
    reasons = []
    common = git(top, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if common is None or Path(common).parent.resolve() != top.resolve():
        reasons.append(('condition', f'{top} is not the main checkout'))
    if not branch:
        return reasons + [('condition', 'integration branch unknown (the round ledger names '
                                        'none and no layer sets integration_branch)')]
    head = git(top, 'rev-parse', 'HEAD')
    tip = git(top, 'rev-parse', '--verify', '--quiet', f'refs/heads/{branch}')
    if tip is None:
        reasons.append(('condition', f'integration branch `{branch}` does not exist'))
    elif head != tip:
        reasons.append(('condition', f'HEAD is not the tip of integration branch `{branch}`'))
    return reasons


def round_ledger(top, session):
    """This round's ledger (the active session record's `ledger_path`) as a dict, or None."""
    if top is None or not session:
        return None
    try:
        record = json.loads((shared_lat_dir(top) / 'sessions' / f'{session}.json').read_text())
        if record.get('status') != 'active':
            return None
        ledger = json.loads(Path(record['ledger_path']).read_text())
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    return ledger if isinstance(ledger, dict) else None


def session_name(top, session):
    """The active session record's HCOM name, or None."""
    try:
        record = json.loads((shared_lat_dir(top) / 'sessions' / f'{session}.json').read_text())
        return record.get('hcom_name') if record.get('status') == 'active' else None
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def integration_branch(ledger, layers):
    """(branch, where it came from) or None: the round ledger's value when it names one,
    otherwise the narrowest layer's top-level `integration_branch`."""
    branch = ledger.get('integration_branch') if ledger else None
    if isinstance(branch, str) and branch:
        return branch, 'the round ledger'
    for layer in layers:
        if layer.present and 'integration_branch' in layer.data:
            return layer.data['integration_branch'], f'{layer.name} integration_branch'
    return None


def round_tickets(ledger):
    """The round ledger's tickets as {(repo or '', number)}; a bare number has no repo."""
    items = ledger.get('items') if ledger else None
    tickets = set()
    for item in items if isinstance(items, list) else []:
        ticket = item.get('ticket') if isinstance(item, dict) else None
        found = re.fullmatch(r'\s*(?:([\w.-]+/[\w.-]+)#|#)?(\d+)\s*', str(ticket or ''))
        if found:
            tickets.add(((found[1] or '').lower(), found[2]))
    return tickets


def ticket_name(ticket):
    return f'{ticket[0]}#{ticket[1]}' if ticket[0] else f'#{ticket[1]}'


def own_tracker(top):
    """The project's own tracker repo, lowercased: the one `-R owner/repo` that the `gh issue`
    commands in docs/agents/issue-tracker.md pass (`gh pr` ones may name the code repo). None
    when the file is missing or those commands name none or several."""
    if top is None:
        return None
    try:
        repos = {repo.lower() for repo in TRACKER_REPO.findall((top / TRACKER_DOC).read_text())}
    except (OSError, UnicodeDecodeError):
        return None
    return repos.pop() if len(repos) == 1 else None


def is_round_ticket(ref, tickets, own=None):
    """A reference names a round ticket with the same number and, when both name a repo, the
    same repo. A bare ledger number stands for the project's own tracker `own`; it also takes
    a qualified reference from a repo some qualified ledger ticket names, or from any repo
    when no ledger ticket names one."""
    repos = {repo for repo, _ in tickets if repo}
    return any(number == ref[1] and (
        repo == ref[0] if repo and ref[0] else
        not (ref[0] and repos and ref[0] not in repos and ref[0] != own))
        for repo, number in tickets)


def repo_ledgers(top):
    """Every work ledger in the repo's main-workspace `.lat/ledgers/*.json` (any session, any
    round, active or ended) as [(file name, dict)]; unreadable ones are left out."""
    if top is None:
        return []
    found = []
    try:
        paths = sorted((shared_lat_dir(top) / 'ledgers').glob('*.json'))
    except OSError:
        return []
    for path in paths:
        try:
            ledger = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(ledger, dict):
            found.append((path.name, ledger))
    return found


def unpushed_commit_problems(top, version, ledger):
    """Commits the remotes lack must each reference a ticket that is on a work ledger of this
    repo (`ledger`, this round's, or any in `.lat/ledgers/`). A ticket-less merge passes as a
    sync merge when each parent is on a remote or an unpushed commit that passed, and at least
    one parent is such an unpushed commit.
    Returns (problems, found): each problem a (kind, reason) pair; `found` maps the file name
    of each other ledger to the ticket numbers that were found only there."""
    own = own_tracker(top)
    own_tickets = round_tickets(ledger)
    others = [(name, round_tickets(other)) for name, other in repo_ledgers(top)]
    log = git(top, 'log', '--reverse', '--topo-order', '--format=%H%x1f%P%x1f%s%x1f%B%x1e',
              version, '--not', '--remotes')
    if log is None:
        return [('error', f'cannot list the commits the remotes lack for {version[:12]}')], {}
    entries = [entry.split('\x1f', 3)
               for entry in filter(None, (part.strip('\n') for part in log.split('\x1e')))]
    unpushed_shas = {sha for sha, *_ in entries}
    foreign, passed, found = [], set(), {}
    for sha, parents, subject, body in entries:  # parents before children
        refs = {(repo.lower(), number) for repo, number in ISSUE_REF.findall(body)}
        elsewhere = set()
        for ref in refs:
            if is_round_ticket(ref, own_tickets, own):
                continue
            home = next((name for name, tickets in others
                         if is_round_ticket(ref, tickets, own)), None)
            if home:
                found.setdefault(home, set()).add(int(ref[1]))
            else:
                elsewhere.add(ref)
        names = sorted(ticket_name(ref) for ref in elsewhere)
        parents = parents.split()
        sync_merge = (len(parents) > 1 and any(p in passed for p in parents)
                      and all(p in passed or p not in unpushed_shas for p in parents))
        if names:
            foreign.append(f'{sha[:12]} "{subject}" ({", ".join(names)})')
        elif not refs and not sync_merge:
            foreign.append(f'{sha[:12]} "{subject}" (no ticket)')
        else:
            passed.add(sha)
    if not foreign:
        return [], found
    return [('condition', 'unpushed commits with no ticket, or a ticket on no LAT ledger in '
                          'this repo: ' + '; '.join(foreign))], found


def load_suite_gate():
    return load_script('suite_gate', SUITE_GATE)


def load_script(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def gate_problems(top, version):
    """Every registered full suite needs a passing record for the version's content: the
    suite gate's own pre-push check, which reads the gate's records and never runs a test.
    Each problem is a (kind, reason) pair."""
    try:
        gate = load_suite_gate()
        lacking = gate.lacking_full_suites(top, version, gate.load_registry(top) or {})
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'full-suite gate check failed: {error}')]
    return [('condition', f'no passing full-suite record for {version[:12]}: '
                          f'{suite["command"]} (in {suite["cwd"]})') for suite in lacking]


def install_gate_problems(top, version):
    """(problems, skill folders checked). Only the full suites inside the skill folders the
    installer would install count, judged by the same suite-gate code the installer uses: the
    latest run on the same folder content must have passed. Without skill folders every
    registered suite counts (gate_problems)."""
    try:
        gate = load_suite_gate()
        folders = list(gate.skill_folders(top).values())
        if not folders:
            return gate_problems(top, version), None
        _, lacking = gate.lacking_folder_suites(top, gate.load_registry(top) or {}, folders,
                                                version)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'full-suite gate check failed: {error}')], None
    why = {'failed': 'the latest run of this content failed', 'missing': 'no run of this content'}
    return [('condition', f'no passing full-suite record for {version[:12]}: '
                          f'{suite["command"]} (in {suite["cwd"]}; skill folder {folder}: '
                          f'{why[result]})')
            for folder, suite, result in lacking], folders


def resolve_version(top, ref):
    return git(top, 'rev-parse', '--verify', '--quiet', f'{ref}^{{commit}}') if top else None


def is_ancestor(top, older, newer):
    """Whether `older` is `newer` or one of its ancestors; False when either is unknown."""
    return git(top, 'merge-base', '--is-ancestor', older, newer) is not None


def deploy_target(effective):
    """The deploy target the history keys on: the project's `target` text, None when unset."""
    return effective.get('target', (None,))[0]


def deploy_history_path(top):
    return shared_lat_dir(top) / DEPLOY_HISTORY


def read_deploy_history(top):
    """The deploy history's entries, oldest first. FileNotFoundError when there is none;
    ValueError names a line that is not a JSON object."""
    path = deploy_history_path(top)
    entries = []
    for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        try:
            entry = json.loads(line)
        except ValueError:
            entry = None
        if not isinstance(entry, dict):
            raise ValueError(f'{path} line {number} is not a JSON object')
        entries.append(entry)
    return entries


def full_success(entry):
    """A successful deploy of every service: a row without `partial` (older rows) is full."""
    return entry.get('result') == 'succeeded' and entry.get('partial') is not True


def last_deploy(top, action, target):
    """(the last successful full deploy of `action` to `target`, the successful partial
    deploys after it, None) or (None, those partial deploys, why there is no usable one). A
    partial deploy leaves the other services older, so it is no base; a failed deploy after the
    base leaves what runs there unknown."""
    try:
        entries = [entry for entry in read_deploy_history(top) if entry.get('action') == action]
    except FileNotFoundError:
        return None, [], f'no deploy history ({deploy_history_path(top)})'
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return None, [], f'deploy history unreadable ({error})'
    same = [entry for entry in entries if entry.get('target') == target]
    found = next((index for index in range(len(same) - 1, -1, -1)
                  if full_success(same[index])), None)
    later = same[found + 1:] if found is not None else same
    partials = [entry for entry in later if entry.get('result') == 'succeeded']
    if found is None:
        other = next((entry for entry in reversed(entries) if full_success(entry)), None)
        if other:
            return None, partials, (
                f'the deploy target changed since the last successful {action} '
                f'(then {json.dumps(other.get("target"), ensure_ascii=False)}, now '
                f'{json.dumps(target, ensure_ascii=False)})')
        return None, partials, f'no successful {action} in the deploy history' + (
            f' except {len(partials)} partial deploy(s), which leave other services older'
            if partials else '')
    failed = [entry for entry in later if entry.get('result') != 'succeeded']
    if failed:
        return None, partials, (
            f'a {action} failed at {failed[-1].get("at")} after the last successful one '
            f'({same[found].get("at")}), so what runs there is unknown')
    return same[found], partials, None


def last_deploy_base(top, version, action, target):
    """(the last successful full deploy, the successful partial deploys after it, None) when
    the commits of all of them are in this repo and `version` or ancestors of it, else (None,
    those partial deploys, why not): an older or diverging version takes a service back."""
    last, partials, why = last_deploy(top, action, target)
    if why:
        return None, partials, why
    for entry in partials:
        commit = entry.get('commit')
        if not isinstance(commit, str) or not resolve_version(top, commit):
            return None, partials, (f'the partial {action} commit `{commit}` ({entry.get("at")}) '
                                    'is not in this repository')
        if not is_ancestor(top, commit, version):
            return None, partials, (
                f'the partial {action} commit {commit[:12]} ({entry.get("at")}) is not an '
                f'ancestor of {version[:12]}, so this deploy would take the services it '
                'updated back')
    commit = last.get('commit')
    if not isinstance(commit, str) or not resolve_version(top, commit):
        return None, partials, (f'the last successful {action} commit `{commit}` is not in this '
                                'repository')
    if not is_ancestor(top, commit, version):
        return None, partials, (f'the last successful {action} commit {commit[:12]} is not an '
                                f'ancestor of {version[:12]}')
    return last, partials, None


def deploy_base_note(top, version, action, target):
    """{commit, at, skipped_partial} of the usable full deploy the check counts from when it
    skipped later partial deploys, else None."""
    last, partials, why = last_deploy_base(top, version, action, target)
    if why or not partials:
        return None
    return dict(commit=last.get('commit'), at=last.get('at'), skipped_partial=len(partials))


def affected_deploy_problems(top, version, action, target):
    """(reasons, basis). A passing post-merge affected summary stands in for the full suite when
    it tested this version's content from the last successful deploy's commit or an ancestor."""
    last, _, why = last_deploy_base(top, version, action, target)
    if why:
        return [why], None
    commit = last['commit']
    tree = git(top, 'rev-parse', f'{version}^{{tree}}')
    try:
        summaries = [record for record in load_suite_gate().read_records()
                     if record.get('kind') == 'affected-summary'
                     and record.get('purpose') == 'post-merge' and record.get('tree') == tree]
    except (OSError, RuntimeError, ValueError) as error:
        return [f'post-merge summary lookup failed: {error}'], None
    if not summaries:
        return [f'no post-merge affected summary for the content of {version[:12]}'], None
    passed = [record for record in summaries if record.get('passed') is True]
    if not passed:
        return [f'the post-merge affected summary for {version[:12]} did not pass'], None
    covering = [record for record in passed if isinstance(record.get('base'), str)
                and is_ancestor(top, record['base'], commit)]
    if not covering:
        bases = ', '.join(sorted({str(record.get('base'))[:12] for record in passed}))
        return [f'the passing post-merge affected summary for {version[:12]} starts at {bases}, '
                f'not at the last successful {action} commit {commit[:12]} or an ancestor'], None
    record = max(covering, key=lambda item: str(item.get('time', '')))
    return [], (f'post-merge affected summary {str(record.get("run_id"))[:12]} passed for '
                f'{version[:12]} from base {record["base"][:12]}, covering the last successful '
                f'{action} {commit[:12]} ({last.get("at")})')


def affected_run_step(top, version, action, target):
    """The step that lets a deploy with a rollback method skip the full suite: the post-merge
    affected run from the last successful deploy's commit, or why there is none to run."""
    last, _, why = last_deploy_base(top, version, action, target)
    if why:
        return (f'no post-merge affected run can cover this deploy ({why}); only a full suite '
                'can')
    command = ' '.join(shlex.quote(str(part)) for part in (
        'uv', 'run', '--no-project', 'python', SUITE_GATE, 'affected', '--purpose', 'post-merge',
        '--base', last['commit']))
    return (f'run the post-merge affected tests from the last successful {action} '
            f'({last.get("at")}) in {top}: {command} (it can queue for several minutes for a host '
            'slot: run it in the background and do not wrap it in `timeout`); then check again')


def changed_paths(top, version, action, target):
    """(the sorted top-level paths, directories or files, changed from the last successful
    deploy to `version`, None) or (None, why they cannot be listed). A move lists both ends."""
    last, _, why = last_deploy_base(top, version, action, target) if version else (
        None, None, 'the version to deploy is unknown')
    if why:
        return None, why
    names = git(top, '-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only',
                last['commit'], version)
    if names is None:
        return None, f'git diff from {last["commit"][:12]} failed'
    return sorted({name.split('/', 1)[0] for name in names.splitlines()}), None


def rerun_only_merge_problems(top, version, ledger):
    """Each group of the newest pre-merge affected summary for the version that passed only on
    the automatic rerun, as a condition, unless a review recorded on the round ledger
    (`lat-ledger.py review-result --rerun-ack`) acknowledges that group's record."""
    tree = git(top, 'rev-parse', f'{version}^{{tree}}')
    try:
        summaries = [record for record in load_suite_gate().read_records()
                     if record.get('kind') == 'affected-summary'
                     and record.get('purpose') == 'pre-merge'
                     and (record.get('commit') == version or record.get('tree') == tree)]
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'pre-merge summary lookup failed: {error}')]
    if not summaries:
        return []
    acks = [ack for review in (ledger or {}).get('reviews') or [] if isinstance(review, dict)
            for ack in review.get('rerun_acks') or [] if isinstance(ack, str) and len(ack) >= 12]
    summary = summaries[-1]
    problems = []
    for group in summary.get('rerun_only') or []:
        fingerprint = str(group.get('fingerprint') or '')
        if fingerprint and any(fingerprint.startswith(ack) for ack in acks):
            continue
        problems.append(('condition', (
            f"the pre-merge affected run {str(summary.get('run_id'))[:12]} for {version[:12]}: "
            f"{group.get('kind')} in {group.get('dir')} PASSED ONLY ON RERUN (failed first: "
            f"{', '.join(map(str, group.get('failed_first') or []))}; record "
            f"{fingerprint[:12] or 'unknown'}). A reviewer must look at those failures; record "
            'it on the round ledger with `lat-ledger.py review-result --row <row> --reviewer '
            f'<name> --clean --rerun-ack {fingerprint[:12] or "<fingerprint>"} --note "<what the '
            'failures were>"`, then check again')))
    return problems


def tiny_merge_problems(top, version, ledger, orchestrator=None):
    """Conditions for each tiny-lane ticket of the round ledger that the merged version
    carries (a row's branch points at it, or a non-merge commit the integration branch lacks
    names the ticket): the tiny check's hard limits from the ticket card's base commit, an impl row the
    orchestrator owns, and the reviewer's four-limit confirmation, which must cover every hint
    the check shows now, on the same content. Rows are grouped by ticket the way the ledger
    does (a bare number is the project's own tracker). Each refusal tells the orchestrator to
    return to the normal flow."""
    items = [item for item in (ledger or {}).get('items') or [] if isinstance(item, dict)]
    own = own_tracker(top) or ''

    def keys(item):
        return {((repo or own).lower(), number) for repo, number in re.findall(
            r'(?<![\w&/])(?:([\w.-]+/[\w.-]+))?#?(\d+)\b', str(item.get('ticket', '')))}
    tickets = list(dict.fromkeys(key for item in items if item.get('tiny') for key in keys(item)))
    if not tickets:
        return []
    try:
        size = load_script('review_size', REVIEW_SIZE)
    except (OSError, SyntaxError, ImportError) as error:
        return [('error', f'tiny check unavailable: {error}')]
    integration = ledger.get('integration_branch')
    # Merge commits left out: merging the integration branch in names tickets it brought along.
    messages = (git(top, 'log', '--no-merges', '--format=%B', version, '--not',
                    f'refs/heads/{integration}') if integration else None) or ''
    reviews = [review for review in ledger.get('reviews') or [] if isinstance(review, dict)]
    problems = []
    for key in tickets:
        rows = [item for item in items if key in keys(item)]
        if not (any(row.get('branch') and git(top, 'rev-parse', f'refs/heads/{row["branch"]}')
                    == version for row in rows)
                or re.search(rf'#{key[1]}\b', messages)):
            continue
        label = f'tiny-lane ticket {ticket_name(key)}'
        impl = next((row for row in rows if row.get('stage') == 'impl' and row.get('card')), None)
        try:
            if impl is None:
                raise ValueError('no impl row with a task card')
            card = impl['card']
            check = size.tiny_check(top, size.card_base(size.card_fields(card), card), version,
                                    integration)
        except ValueError as error:
            problems.append(('condition', f'{label}: the tiny check cannot run ({error}); '
                                          f'{size.NORMAL_FLOW}'))
            continue
        refused = check['problems'] + size.orchestrator_problems(
            rows, ledger.get('orchestrator'), orchestrator)
        problems += [('condition', f'{label}: {reason}; {size.NORMAL_FLOW}')
                     for reason in refused]
        if refused:
            continue
        ids = {row.get('id') for row in rows}
        confirmed = [review['tiny'] for review in reviews
                     if review.get('row') in ids and isinstance(review.get('tiny'), dict)]
        shown = ('; hints the confirmation must address: ' + '; '.join(check['hints'])
                 if check['hints'] else '')
        record = (f'`lat-ledger.py review-result --row {impl.get("id")} --reviewer <name> '
                  '--clean --tiny-confirm' + (' --tiny-hints "<how each hint was checked>"'
                                              if check['hints'] else '') + '`')
        if not confirmed:
            problems.append(('condition', (
                f'{label} has no reviewer confirmation of the four limits (one ticket, at most '
                f'{size.TINY_CODE_LINES} added code lines, no new feature, no data or storage '
                f'format change){shown}. The reviewer confirms with {record}; otherwise '
                f'{size.NORMAL_FLOW}')))
            continue
        if confirmed[-1].get('content') != check['content']:
            problems.append(('condition', (
                f'{label}: the change differs from what the reviewer confirmed (content '
                f'{str(confirmed[-1].get("content"))[:12]} at commit '
                f'{str(confirmed[-1].get("commit"))[:12]}, now {check["content"][:12]} at '
                f'{version[:12]}){shown}. The reviewer looks at the new change and confirms '
                f'again with {record}; otherwise {size.NORMAL_FLOW}')))
            continue
        missing = [hint for hint in check['hints'] if hint not in confirmed[-1].get('hints', [])]
        if missing:
            problems.append(('condition', (
                f'{label}: the reviewer confirmation does not cover these hints: '
                f'{"; ".join(missing)}. The reviewer confirms again with {record}; otherwise '
                f'{size.NORMAL_FLOW}')))
    return problems


def holds_path(top):
    return shared_lat_dir(top) / HOLDS


def read_holds(top):
    """Every hold ever placed in this repo, oldest first; a missing file holds none."""
    path = holds_path(top)
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return []
    except (OSError, UnicodeDecodeError, ValueError) as error:
        raise ValueError(f'unreadable hold file {path} ({error})') from None
    holds = data.get('holds') if isinstance(data, dict) else None
    if not isinstance(holds, list) or not all(map(valid_hold, holds)):
        raise ValueError(f'hold file {path} is not an object with a list `holds`, each a full '
                         'commit ID with decision, by and at, and `released` null or the '
                         'same three fields')
    return holds


def valid_hold(hold):
    """A row a check can trust; anything else must not count as held or as released."""
    def signed(row):
        return isinstance(row, dict) and all(
            isinstance(row.get(key), str) and row[key] for key in ('decision', 'by', 'at'))
    return (signed(hold) and isinstance(hold.get('commit'), str)
            and FULL_SHA.fullmatch(hold['commit']) is not None
            and ('released' in hold and hold['released'] is None or signed(hold.get('released'))))


def contains_strictly(top, older, newer):
    """Whether `older` is `newer` or its ancestor; raises when Git cannot tell, so a hold
    never stops counting because an object is unreadable. A held commit this repo no longer
    has (rewritten, then pruned) is in no version."""
    def asks(*args):  # exit 0 yes, 1 no, anything else Git could not tell
        result = subprocess.run(['git', '-C', str(top), *args], capture_output=True, text=True,
                                timeout=30)
        if result.returncode not in (0, 1):
            raise ValueError(f'cannot tell whether {newer[:12]} contains held commit '
                             f'{older[:12]} ({result.stderr.strip()})')
        return result.returncode == 0
    return (asks('rev-parse', '--verify', '--quiet', f'{older}^{{commit}}')
            and asks('merge-base', '--is-ancestor', older, newer))


def held_problems(top, contains):
    """A condition naming every unreleased hold whose commit `contains(full SHA)` accepts, as
    a list of (kind, reason) pairs; an unreadable hold file is an error."""
    try:
        holds = [hold for hold in read_holds(top) if hold['released'] is None]
        found = [f'{hold["commit"][:12]} (decision {hold.get("decision")})'
                 for hold in holds if contains(hold['commit'])]
    except ValueError as error:
        return [('error', str(error))]
    return [('condition', 'held commits the user chose not to push or deploy; only a '
                          'human-answered decision releases them: ' + ', '.join(found))
            ] if found else []


def unpushed(top, version):
    """Whether a commit is in `version` and on no remote: the push check's range."""
    listed = git(top, 'rev-list', version, '--not', '--remotes')
    if listed is None:
        raise ValueError(f'cannot list the commits the remotes lack for {version[:12]}')
    return set(listed.split()).__contains__


def evaluate(action, *, branch=None, commit=None, workspace=None, session=None):
    """The check's verdict as a dict: verdict, action, target, basis lines, reasons, and
    reason_kinds giving each reason's kind (REASON_KINDS) in the same order."""
    workspace = Path(workspace or Path.cwd())
    session = session or next((os.environ[key] for key in SESSION_ENVS if os.environ.get(key)),
                              None)
    target = ' '.join(part for part in (branch, commit) if part)
    result = dict(verdict='ask', action=action, target=target, basis=[], reasons=[],
                  reason_kinds=[])
    fixes = []

    def ask(kind, *reasons):
        result['reasons'] += reasons
        result['reason_kinds'] += [kind] * len(reasons)

    def ask_each(problems):
        for kind, reason in problems:
            ask(kind, reason)

    if action in ALWAYS_ASK:
        ask('always-ask', f'always ask: {ALWAYS_ASK[action]}; no setting can pre-authorize it')
        return result
    if action not in ACTIONS:
        ask('error', f'unknown action `{action}`; known: {", ".join(ACTIONS)}')
        return result
    layers, problems, top, _ = load_layers(workspace)
    if problems:
        ask('error', *problems)
        return result
    if top is None and action in NEEDS_GIT:
        # Branches, commits, suite records and the main checkout are all Git; without it no
        # condition can hold, whatever a layer allows.
        ask('always-ask', f'{workspace} is not in a Git repository; {action} is checked '
                          'against Git (branch, commits, main checkout), so it always asks here')
        return result
    effective = action_settings(layers, action)
    label = f'actions.{action}'
    allow = effective.get('allow')
    if allow is None:
        ask('unset', f'no layer sets {label}.allow')
    elif allow[0] is False:
        ask('allow-false', f'{label}.allow=false from {origin(allow[1], allow[2])}')
    else:
        result['basis'].append(describe('allow', *allow, label))
    hours = effective.get('hours')
    if hours:
        zone = effective['timezone']
        now = current_time().astimezone(ZoneInfo(zone[0]))
        window = (f'{label}.hours {hours[0]} from {origin(hours[1], hours[2])}, '
                  f'timezone {zone[0]} from {origin(zone[1], zone[2])}')
        if in_window(hours[0], now):
            result['basis'].append(f'now {now:%H:%M} is inside {window}')
        else:
            ask('condition', f'now {now:%H:%M} is outside {window}')
    if action in BRANCH_ACTIONS:
        branches = effective.get('branches')
        if not branch:
            ask('error', '--branch is required for this action')
        elif branches is None:
            ask('unset', f'no layer sets {label}.branches')
        elif branch not in branches[0]:
            ask('condition', f'branch `{branch}` is not in {label}.branches '
                             f'{json.dumps(branches[0])} from {origin(branches[1], branches[2])}')
        else:
            result['basis'].append(describe('branches', *branches, label))
    ledger = round_ledger(top, session) if action in GATE_ACTIONS else None
    version = None
    if action in MAIN_CHECKOUT_ACTIONS:
        found = integration_branch(ledger, layers)
        ask_each(main_checkout_problems(top, found and found[0]))
        if found:
            result['basis'].append(f'integration branch `{found[0]}` from {found[1]}')
        version = resolve_version(top, 'HEAD')
        if commit and resolve_version(top, commit) != version:
            ask('condition', f'commit `{commit}` is not HEAD')
        if action == 'deploy-prod' and version:
            ask_each(held_problems(top, lambda held: contains_strictly(top, held, version)))
    if action == 'deploy-test':
        found = effective.get('target')
        if found is None:
            ask('condition', 'the project layer does not set actions.deploy-test.target')
        else:
            result['basis'].append(describe('target', *found, label))
    if action == 'push' and branch:
        version = resolve_version(top, commit or f'refs/heads/{branch}')
        if version is None:
            ask('error', f'cannot resolve the version to push (`{commit or branch}`)')
        else:
            problems, found = unpushed_commit_problems(top, version, ledger)
            ask_each(problems)
            try:
                ask_each(held_problems(top, unpushed(top, version)))
            except ValueError as error:
                ask('error', str(error))
            if not problems:
                result['basis'].append(
                    f'every unpushed commit of {version[:12]} references a ticket on a LAT '
                    'ledger of this repo' + ''.join(
                        f'; {", ".join(f"#{n}" for n in sorted(tickets))} on {name}'
                        for name, tickets in sorted(found.items())))
    merged = resolve_version(top, commit) if action == 'merge' and commit else None
    if action == 'merge' and not merged and any(
            isinstance(item, dict) and item.get('tiny')
            for item in (round_ledger(top, session) or {}).get('items') or []):
        ask('condition', 'the round ledger has tiny-lane tickets, so the tiny check needs the '
                         'version to merge: give --commit with a commit of '
                         f'{top}' + (f' (`{commit}` is not one)' if commit else ''))
    if merged:  # merge never required --commit to resolve; without it there is nothing to look up
        ledger = round_ledger(top, session)
        ask_each(rerun_only_merge_problems(top, merged, ledger))
        ask_each(tiny_merge_problems(top, merged, ledger, session_name(top, session)))
    if action == 'install-host' and version:
        problems, folders = install_gate_problems(top, version)
        ask_each(problems)
        if not problems and folders:
            result['basis'].append(f'every full suite in the {len(folders)} skill folders '
                                   f'passed for {version[:12]}')
        elif not problems:
            result['basis'].append(f'every registered full suite passed for {version[:12]}')
    elif action in GATE_ACTIONS and version and (action != 'push' or branch == 'main'):
        rollback = effective.get('rollback') if action in DEPLOY_ACTIONS else None
        affected = None
        if rollback and rollback[0].strip():  # blank text states no method
            affected, basis = affected_deploy_problems(top, version, action,
                                                       deploy_target(effective))
            if not affected:
                result['basis'] += [describe('rollback', *rollback, label),
                                    'no full suite needed: ' + basis]
        if affected is None or affected:
            problems = gate_problems(top, version)
            if problems and affected:
                ask_each(('condition', 'rollback is set, but the post-merge affected tests do '
                                       f'not cover this deploy: {reason}; a full suite is '
                                       'required') for reason in affected)
                fixes.append(affected_run_step(top, version, action, deploy_target(effective)))
            elif problems and action in DEPLOY_ACTIONS:
                ask('condition', f'no rollback method is set for {action}; a full suite is '
                                 'required')
                fixes += ['to deploy without a full suite, first set `rollback = "<how to roll '
                          f'back>"` under [actions.{action}] in the project layer '
                          f'{layers[0].location} (the global layer\'s `rollback` does not '
                          'count)', affected_run_step(top, version, action,
                                                      deploy_target(effective))]
            ask_each(problems)
            if not problems:
                result['basis'].append(f'every registered full suite passed for {version[:12]}')
    if fixes:
        result['fixes'] = fixes
    if action in DEPLOY_ACTIONS and version:
        note = deploy_base_note(top, version, action, deploy_target(effective))
        if note:
            result['deploy_base'] = note
    runbook = effective.get('runbook') if action in DEPLOY_ACTIONS else None
    if runbook and runbook[0].strip():  # blank text names no doc
        paths, why = changed_paths(top, version, action, deploy_target(effective))
        result['runbook'] = dict(path=runbook[0], changed_paths=paths)
        if why:
            result['runbook']['changed_paths_unknown'] = why
    if not result['reasons']:
        result['verdict'] = 'allow'
    return result


def verdict_line(result):
    head = f'{result["verdict"]} {result["action"]}' + (
        f' {result["target"]}' if result['target'] else '')
    if result['verdict'] == 'allow':
        return f'{head} — basis: ' + '; '.join(result['basis'])
    return f'{head} — reasons: ' + '; '.join(result['reasons'])


class Refused(Exception):
    """The write was refused; nothing was changed."""


class LayerInvalid(Refused):
    """The settings file already has errors; `problems` lists them."""

    def __init__(self, problems):
        super().__init__('; '.join(problems) + '; fix it by hand first')
        self.problems = problems


class Conflict(Refused):
    """The settings file is not the one the writer read."""


def session_of(args):
    return args.session_id or next(
        (os.environ[key] for key in SESSION_ENVS if os.environ.get(key)), None)


@contextmanager
def locked(lock_path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def controller_workspace(args):
    """Where this controller's session record lives; `grant` has no --controller-workspace."""
    return Path(getattr(args, 'controller_workspace', None) or args.workspace or Path.cwd())


def round_owner(args):
    """(project folder, session ID) the write belongs to: the Git top level, or a controller's
    folder outside Git, whose own .lat holds its session records (locate_project)."""
    root, session = project_folder(controller_workspace(args)), session_of(args)
    if not session or not DECISION_ID.fullmatch(session):
        raise Refused('no valid session ID (--session-id, $CLAUDE_CODE_SESSION_ID or '
                      '$CODEX_THREAD_ID)')
    return root, session


def restore(path, original, written):
    """Undo one write of ours; `original` None means the file did not exist."""
    if original is None:
        if path.read_bytes() != written:
            raise ValueError(f'{path} changed after our write')
        path.unlink()
    else:
        write_text_atomic(path, original.decode('utf-8'), expected=written)


def sections(text, heading):
    """Lines of every `## <heading>…` section, in order."""
    found, inside = [], False
    for line in text.splitlines():
        if line.startswith('## '):
            inside = line[3:].lstrip().startswith(heading)
            if inside:
                found.append([line])
            continue
        if inside:
            found[-1].append(line)
    return found


def human_answer_problems(path):
    """Why the decision record holds no human answer; an empty list means it does."""
    try:
        text = path.read_text(encoding='utf-8')
    except FileNotFoundError:
        return [f'decision record {path} not found'], ''
    except (OSError, UnicodeDecodeError) as error:
        return [f'decision record {path} unreadable ({error})'], ''
    problems = []
    status = read_decision_status(path)
    if status.error or status.status not in HUMAN_ANSWERED:
        problems.append(f'{path.stem} status is {status.status or status.error}, not '
                        f'{" or ".join(HUMAN_ANSWERED)}')
    if not any(re.match(r'^- 來源：\s*\S', line) for section in sections(text, '答覆')
               for line in section):
        problems.append(f'{path.stem} has no answer section with a `- 來源：` line')
    return problems, text


def answer_names_revision(section, revision, record_revision):
    """Whether an answer section answers `revision`. One whose heading and question line name
    no version answers `record_revision`, a list of at most one."""
    named = [line for line in section
             if line.startswith('## ') or re.match(r'^- (題目|題目版本|題號版本|revision)[：:]', line)]
    versions = re.findall(r'(?<![0-9A-Za-z_-])r([1-9][0-9]*)(?![0-9A-Za-z_-])', '\n'.join(named))
    return revision in (versions or record_revision)


def prior_promise_problem(basis, decisions):
    """Why `<ID> r<N>` names no recorded human answer, or None when it does."""
    match = re.fullmatch(r'(\S+) r([1-9][0-9]*)', basis)
    if not match or not DECISION_ID.fullmatch(match[1]):
        return f'依據格式應為 `<待決 ID> r<版本>`：{basis}'
    path = Path(decisions) / f'{match[1]}.md'
    if not path.is_file():
        return f'{match[1]} 紀錄不存在'
    try:
        text = path.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError) as error:
        return f'{match[1]} 紀錄讀不出（{error}）'
    # A pending record was reopened at a new version, so a section naming no version answers
    # an earlier one that it cannot tell.
    record_revision = ([] if read_decision_status(path).status == 'pending' else
                       re.findall(r'^- version:\s*r([0-9]+)\b', text, re.MULTILINE | re.IGNORECASE)[:1])
    if not any(re.match(r'^- 來源：\s*\S', line)
               and answer_names_revision(section, match[2], record_revision)
               for heading in ANSWER_HEADINGS for section in sections(text, heading)
               for line in section):
        return f'{match[1]} 沒有 r{match[2]} 的真人答覆（`## 答覆` 段落與 `- 來源：` 行）'
    return None


def must_ask_problem(basis):
    """`(error, warning)` for a must-ask basis against the global [advisor] section, which is
    the only layer that counts; settings that cannot be read only warn."""
    if basis in MUST_ASK_WORDS:
        return None, None
    layers = load_layers(None)[0]
    if layers[1].problems:
        return None, '；'.join(layers[1].problems)
    settings = advisor_settings(layers)
    if basis in SETTLEABLE_WORDS:
        if settings.get('may_settle', ([],))[0]:
            return f'全域 may_settle 不是空的，{basis} 可能由參謀定案，照常諮詢', None
        return None, None
    if basis in [item.strip() for item in settings.get('must_ask', ([],))[0]]:
        return None, None
    return f'依據不在全域 must_ask 內，也不是 {"、".join(MUST_ASK_WORDS)}：{basis}', None


def exempt_basis_problem(category, basis, decisions):
    """`(error, warning)` for an exemption that needs a basis; both None when it holds."""
    if not basis:
        return '缺依據行（- exempt-basis:）', None
    if category == 'prior-promise':
        return prior_promise_problem(basis, decisions), None
    return must_ask_problem(basis)


def toml_value(value):
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, list):
        return '[' + ', '.join(json.dumps(item, ensure_ascii=False) for item in value) + ']'
    return json.dumps(value, ensure_ascii=False)
TABLE_HEADER = re.compile(r'^\s*\[\s*([^\[\]]+?)\s*\]\s*(?:#.*)?$')


def parses(text):
    try:
        tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return False
    return True


def assignment(key, value):
    if key in ADVISOR_LISTS:
        items = ''.join(f'  {toml_value(item)},\n' for item in value)
        return f'{key} = [\n{items}]\n'
    return f'{key} = {toml_value(value)}\n'


def line_comment(line):
    """The `# …` ending this line of TOML, outside any string; empty when it has none."""
    quote, escaped = None, False
    for index, char in enumerate(line):
        if escaped:
            escaped = False
        elif quote:
            escaped = char == '\\' and quote == '"'
            quote = None if char == quote else quote
        elif char in '"\'':
            quote = char
        elif char == '#':
            return line[index:].rstrip('\n')
    return ''


def replace_key(body, index, key, value):
    """Set or (value None) delete the key assigned at body[index]. A new one-line value keeps the
    comment closing its line; every comment inside a multi-line value moves above the key."""
    stop = next((stop for stop in range(index + 1, len(body) + 1)
                 if parses(''.join(body[index:stop]))), index + 1)
    new = []
    kept = [comment + '\n' for line in body[index:stop] if stop > index + 1
            and (comment := line_comment(line))]
    if value is not None:
        comment = line_comment(body[index]) if stop == index + 1 else ''
        new = [assignment(key, value)]
        if comment:
            new = [f'{new[0].rstrip()}  {comment}\n']
    body[index:stop] = [*kept, *new]


def edit_section(text, path, values):
    """Set `values` inside the table named by `path` and leave every other byte of `text` alone;
    a value of None deletes the key."""
    lines = text.splitlines(keepends=True)
    header = re.compile(r'\s*\.\s*'.join(
        rf"""(?:{re.escape(part)}|"{re.escape(part)}"|'{re.escape(part)}')""" for part in path))
    start = next((index for index, line in enumerate(lines)
                  if (match := TABLE_HEADER.match(line)) and header.fullmatch(match[1])), None)
    if start is None:
        prefix = text if not text or text.endswith('\n') else text + '\n'
        return (prefix + ('\n' if prefix.strip() else '') + f'[{".".join(path)}]\n'
                + ''.join(assignment(key, value) for key, value in values.items()
                          if value is not None))
    end = next((index for index in range(start + 1, len(lines))
                if lines[index].lstrip().startswith('[')), len(lines))
    body = lines[start + 1:end]
    for key, value in values.items():
        pattern = re.compile(rf'^\s*(?:{key}|"{key}"|\'{key}\')\s*=')
        index = next((i for i, line in enumerate(body) if pattern.match(line)), None)
        if index is not None:
            replace_key(body, index, key, value)
        elif value is not None:
            last = max((i for i, line in enumerate(body)
                        if line.strip() and not line.lstrip().startswith('#')), default=-1)
            if last >= 0 and not body[last].endswith('\n'):
                body[last] += '\n'  # the file's final line, written without a newline
            elif last < 0 and not lines[start].endswith('\n'):
                lines[start] += '\n'
            body.insert(last + 1, assignment(key, value))
    return ''.join(lines[:start + 1] + body + lines[end:])


def write_file_layer(path, edits, *, expected_sha256=None):
    """Apply {table path: {key: value or None}} to one settings file. (bytes before, bytes after).
    `expected_sha256` refuses a file other than the one the writer read."""
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    try:
        text = (original or b'').decode('utf-8')
        data = tomllib.loads(text)
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise Refused(f'{path} is not readable TOML ({error}); fix it by hand first') from None
    if problems := validate(data, str(path)):
        raise LayerInvalid(problems)
    if expected_sha256 is not None and content_hash(original) != expected_sha256:
        raise Conflict(f'{path} changed after it was read')
    updated, expected = text, json.loads(json.dumps(data))
    for table, values in edits.items():
        updated = edit_section(updated, table, values)
        target = expected
        for part in table:
            target = target.setdefault(part, {})
        for key, value in values.items():
            if value is None:
                target.pop(key, None)
            else:
                target[key] = value
    try:
        result = tomllib.loads(updated)
    except tomllib.TOMLDecodeError:
        result = None
    if result != expected or validate(result, str(path)):
        names = ', '.join(f'[{".".join(table)}]' for table in edits)
        raise Refused(f'could not edit {names} in {path} without touching other settings; edit '
                      'the file by hand')
    return original, write_text_atomic(path, updated, expected=original)


def board_writes_path():
    """The log of board writes, in the board's state folder because it spans projects."""
    state = os.environ.get('LAT_BOARD_STATE_DIR') or Path(
        os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'lat/board'
    return Path(state) / BOARD_WRITES


def append_board_write(entry):
    path = board_writes_path()
    with locked(path.with_name(f'.{path.name}.lock')):
        try:
            original = path.read_bytes()
        except FileNotFoundError:
            original = None
        entry = dict(at=datetime.now(timezone.utc).isoformat(), kind='board', **entry)
        write_text_atomic(path, (original or b'').decode('utf-8')
                          + json.dumps(entry, ensure_ascii=False) + '\n', expected=original)


def undo_lines(data, edits):
    """What to change by hand to put these edits back, given the settings before them."""
    lines = []
    for table, values in edits.items():
        before = data
        for part in table:
            before = before.get(part, {})
        for key in values:
            head = f'[{".".join(table)}] {key}'
            lines.append(f'{head} 改回 {toml_value(before[key])}' if key in before else f'{head} 移除')
    return lines


def board_view(layer):
    """One layer as the board edits it; no settings when its file has errors."""
    usable = layer.present and not layer.problems
    return dict(path=layer.location, exists=layer.present, sha256=layer.sha256,
                problems=layer.problems,
                actions={name: section(layer, ('actions', name)) or {} for name in ACTIONS}
                if usable else {},
                advisor=(section(layer, ('advisor',)) or {}) if usable else {})


def board_settings(workspace=None):
    """Each layer's own settings and the merged result; the project layer needs a workspace."""
    layers, problems, _, root = load_layers(workspace)
    def origin_of(found):
        return {key: dict(value=value, layer=name, source=source)
                for key, (value, name, source) in found.items()}

    views = dict(project=board_view(layers[0]), **{'global': board_view(layers[1])})
    if root is None:
        del views['project']
    # A file with errors makes every check ask, so nothing it says is in effect.
    return dict(status='ok', layers=views, problems=problems,
                effective=dict(actions={}, advisor={}) if problems else dict(
                    actions={name: origin_of(action_settings(layers, name)) for name in ACTIONS},
                    advisor=origin_of(advisor_settings(layers))),
                project_advisor=bool(layers[0].present and 'advisor' in layers[0].data))


def board_text(value, what):
    if not isinstance(value, str) or not value.strip():
        raise Refused(f'{what}不能是空白')
    return value.strip()


def board_list(value, what, *, single_word=False):
    if not isinstance(value, list):
        raise Refused(f'{what}必須是清單')
    items = [board_text(item, what) for item in value]
    if single_word and any(len(item.split()) > 1 for item in items):
        raise Refused(f'{what}不能有空白字元')
    return list(dict.fromkeys(items)) or None


def board_section_edits(current, wanted, cleaners, name):
    """{key: new value or None} for what `wanted` changes from `current`."""
    if not isinstance(wanted, dict):
        raise Refused(f'{name} 的改動格式不對')
    values = {}
    for key, value in wanted.items():
        if key not in cleaners:
            raise Refused(f'{name} 不能設定 {key}')
        value = None if value is None else cleaners[key](value)
        if value != current.get(key):
            values[key] = value
    return values


def board_allow(value):
    if type(value) is not bool:
        raise Refused('allow 必須是 true 或 false')
    return value


def board_target(value):
    if not isinstance(value, str):
        raise Refused('測試環境必須是文字')
    return value.strip() or None


def board_edits(layer, data, changes):
    """Turn the board's {actions: {name: {key: value or null}}, advisor: {…}} into edits holding
    only what differs from the file. It offers only what the board may set on this layer."""
    if not isinstance(changes, dict) or changes.keys() - {'actions', 'advisor'}:
        raise Refused('改動格式不對')
    edits = {}
    actions = changes.get('actions', {})
    if not isinstance(actions, dict):
        raise Refused('改動格式不對')
    for action, wanted in actions.items():
        if action not in ACTIONS:
            raise Refused(f'{action} 不能預先授權')
        cleaners = dict(allow=board_allow)
        if action in BRANCH_ACTIONS:
            cleaners['branches'] = lambda value: board_list(value, '分支名稱', single_word=True)
        if action == 'deploy-test' and layer == 'project':
            cleaners['target'] = board_target
        current = data.get('actions', {}).get(action, {})
        if values := board_section_edits(current, wanted, cleaners, action):
            edits[('actions', action)] = values
    if 'advisor' in changes:
        if layer != 'global':
            raise Refused('參謀範圍只能在全域設定修改')
        cleaners = {key: lambda value: board_list(value, '參謀範圍') for key in ADVISOR_LISTS}
        if values := board_section_edits(data.get('advisor', {}), changes['advisor'], cleaners,
                                         'advisor'):
            edits[('advisor',)] = values
    return edits


def board_write(layer, workspace, expected_sha256, changes):
    """Write one layer for the board, as one JSON-ready result. `status` is ok, conflict (the file
    is not the one read), invalid (refused; nothing changed), log_failed (no record could be
    written, so the file was restored) or restore_failed (nor could it be restored)."""
    if layer == 'global':
        target = global_path()
    else:
        try:
            target = shared_lat_dir(project_folder(workspace)) / 'preauth.toml'
        except Refused as error:
            return dict(status='invalid', reason=f'沒有寫入：{error}', problems=[])
    try:
        with locked(target.with_name(f'.{target.name}.lock')):
            result = board_write_locked(layer, target, expected_sha256, changes)
    except LayerInvalid as error:
        return dict(status='invalid', reason='設定檔有錯，沒有寫入，修好檔案後重新載入',
                    problems=error.problems)
    except Conflict:
        return dict(status='conflict', reason='設定檔已被改過，沒有寫入，請重新載入', problems=[])
    except Refused as error:
        return dict(status='invalid', reason=f'沒有寫入：{error}', problems=[])
    return dict(result, settings=board_settings(workspace)) if result['status'] == 'ok' else result


def board_write_locked(layer, target, expected_sha256, changes):
    loaded, problems = file_layer(layer, target)
    if problems:
        raise LayerInvalid(problems)
    if loaded.sha256 != expected_sha256:
        raise Conflict(f'{target} changed after it was read')
    edits = board_edits(layer, loaded.data, changes)
    listed = [dict(section='.'.join(table), key=key, value=value)
              for table, values in edits.items() for key, value in values.items()]
    if not edits:
        return dict(status='ok', changes=[])
    stamp = f'board:{datetime.now().astimezone().isoformat(timespec="seconds")}'
    stamped = {table: dict(values, source=stamp) for table, values in edits.items()}
    before, written = write_file_layer(target, stamped, expected_sha256=expected_sha256)
    try:
        append_board_write(dict(layer=layer, file=str(target), changes=listed, source=stamp))
    except (OSError, ValueError) as error:
        # A write the report cannot list must not stay in effect.
        try:
            restore(target, before, written)
        except (OSError, ValueError) as undo:
            try:
                current = target.read_text(encoding='utf-8')
            except (OSError, UnicodeDecodeError) as unread:
                current = f'（讀不到：{unread}）'
            return dict(status='restore_failed', current=current,
                        to_undo=undo_lines(loaded.data, stamped),
                        reason=f'紀錄寫不進去（{error}），也無法還原（{undo}），請手動改回 {target}')
        return dict(status='log_failed', reason=f'紀錄寫不進去（{error}），設定已還原')
    return dict(status='ok', changes=listed)
