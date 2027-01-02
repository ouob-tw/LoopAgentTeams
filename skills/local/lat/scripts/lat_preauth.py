"""LAT 2 pre-authorization, execution, reporting and Git push checks."""
import argparse
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
import fcntl
from functools import lru_cache
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tomllib
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
import tempfile
from typing import NamedTuple

try:
    from lat_session import CLIENTS, session_path
except ModuleNotFoundError:
    from lat import CLIENTS, session_path
from _lat_common import run_cli, shared_lat_dir

_UNSET = object()


def _current_bytes(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def write_text_atomic(path, text, *, expected=_UNSET, mode=None):
    """Compare bytes and replace durably; callers own any surrounding lock."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    original = _current_bytes(path) if expected is _UNSET else expected
    if mode is None:
        mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         delete=False) as stream:
            temporary = Path(stream.name)
            os.fchmod(stream.fileno(), mode)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            if _current_bytes(path) != original:
                raise ValueError(f'Concurrent change detected: {path}; retry after inspection')
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return text.encode('utf-8')
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


class DecisionStatus(NamedTuple):
    status: str | None
    error: str | None


def read_decision_status(path):
    """Read the first status line; malformed values carry a diagnostic."""
    for line in Path(path).read_text(encoding='utf-8').splitlines():
        match = re.match(r'^- status:(.*)$', line, re.IGNORECASE)
        if not match:
            continue
        value = match.group(1).strip().lower()
        if not value:
            return DecisionStatus(None, '狀態值為空或只有空白')
        status = value.split()[0]
        if status != 'pending' and 'pending' in value[len(status):]:
            return DecisionStatus(None, '第一個字不是 pending，但後面含有 pending')
        return DecisionStatus(status, None)
    return DecisionStatus(None, '沒有狀態行（- status:）')


def read_decision_action(path):
    """`(action, branch, commit)` from the first `- action:` line, or None without one.

    merge and push name the branch before the commit, deploy its branch and site; the other
    actions take no branch, so their second word is the commit. Missing words are None; an
    empty line gives ''.
    """
    return action_words(Path(path).read_text(encoding='utf-8'))


def action_words(text):
    for line in text.splitlines():
        match = re.match(r'^- action:(.*)$', line, re.IGNORECASE)
        if match:
            action, branch, _, commit = split_action(match.group(1))
            return action, branch, commit
    return None


def split_action(line):
    """(action, branch, site, commit) of an action line: `merge|push <branch> [commit]`,
    `deploy <branch> <site> <commit>`, or `<another action> [commit]`. A deploy line with another
    number of words names no commit, so it approves nothing."""
    words = line.split()
    action, rest = (words[0], words[1:]) if words else ('', [])
    if action == 'deploy':
        return (action, *rest) if len(rest) == 3 else (action, rest[0] if rest else None, None, None)
    rest = [*rest, None, None]
    return (action, rest[0], None, rest[1]) if action in ('merge', 'push') else (action, None, None, rest[0])


def read_action_site(path):
    """The site a `deploy` question names, or None."""
    found = re.search(r'^- action:(.*)$', Path(path).read_text(encoding='utf-8'), re.M | re.I)
    return split_action(found[1])[2] if found else None


ACTIONS = {'merge': 'merge into the integration branch', 'push': 'push to the remote',
           'deploy-test': 'deploy to the test environment',
           'deploy-preview': 'deploy to the preview site',
           'deploy-prod': 'deploy to production',
           'install-host': "update the host's installed skills and hooks",
           'appearance': 'change only how an existing screen looks'}
# Standing permissions: the controller and advisors cite their check; nothing runs them.
STANDING_ACTIONS = ('appearance',)
STANDING_KEYS = ('allow', 'source', 'hours', 'timezone')
# Not actions: no setting can pre-authorize these, so naming one always asks.
ALWAYS_ASK = {'change-acceptance': 'changing or cutting confirmed acceptance criteria',
              'spend': 'spending money or account quota',
              'delete-user-data': "deleting the user's data or shredding it",
              'new-ticket': 'opening new tickets that widen the work'}
# Each ask reason's kind. ADVISOR_KINDS says which of them two advisors may answer for.
REASON_KINDS = {'allow-false': 'a layer sets allow=false',
                'branch-list': 'the branch is not in actions.*.branches',
                'rollback': 'the commit is an earlier production version',
                'condition': 'a condition the tool enforces does not hold',
                'missing-record': 'a merge has no done impl row, independent review or QA on record',
                'recorded-failure': 'a LAT ledger holds a failed QA or an open 甲 or 乙 against it',
                'no-ticket': 'an unpushed commit names no ticket of this project',
                'unset': 'no layer sets allow or branches',
                'release': 'a new version on the production branch, which the user confirms',
                'always-ask': 'no setting can pre-authorize it',
                'error': 'the check could not judge it'}
USER_ONLY_KINDS = ('allow-false', 'condition', 'branch-list', 'rollback', 'release', 'no-ticket', 'recorded-failure')
# What two advisors may answer for (#1046): a permission no layer gave, a branch the list does not
# name, and for production a redeploy of a deployed commit, also under allow=false. A merge that only
# lacks records too (#1070). A condition is a gate, so it stays with the user. So does anything that
# releases.
ADVISOR_KINDS = ('unset', 'branch-list', 'rollback', 'missing-record')
RELEASE_BRANCHES = ('main', 'master')
ADVISOR_STATUSES = ('advisor-resolved', 'proxy-confirmed', 'assumed', 'prototype-decided')
# Each reason also carries a fix (reason_fixes) when the agent can settle it alone; a reason
# without one needs the user. When every reason has a fix the verdict is `fix`: the check sends
# the action back to the agent instead of asking the user. Each `check` or `do` that sends the
# same action (branch and version) back counts; past SEND_BACK_LIMIT the verdict is `escalate`
# and the orchestrator decides. Rechecks of questions and delivery only read the count. A
# human answer waives a reason that has a fix only when it came after the escalation.
SEND_BACK_LIMIT = 3
FULL_SUITE_FIX = 'run that full suite with `suite-gate.py run` on this commit, then check again'
TINY_FIX = ('get the reviewer confirmation the reason names, or take the ticket through the '
            'normal flow (`ledger leave-tiny`)')
ACTION_KEYS = {'allow': bool, 'branches': list, 'target': str, 'rollback': str, 'runbook': str,
               'source': str, 'hours': str, 'timezone': str, 'worktree': str,
               'always': list}  # the user's standing yeses (lat_preauth_always)
# Only the project knows its environments, how to roll them back and where its deploy doc is.
PROJECT_ONLY_KEYS = ('target', 'rollback', 'runbook', 'worktree', 'always')
ADVISOR_KEYS = {'extended': bool, 'may_settle': list, 'must_ask': list, 'source': str}
# [unattended] holds the mode a new controller starts in; lat.py unattended reads it.
UNATTENDED_KEYS = {'mode': str, 'ticket_confirmation': bool, 'assume_defaults': bool,
                   'prototype_decide': bool, 'max_hours': int, 'source': str}
UNATTENDED_MODES = ('manual', 'unattended', 'follow-global')
TOP_KEYS = {'version', 'actions', 'advisor', 'integration_branch', 'unattended', 'spend', 'sites',
            'branch_targets'}
# [sites.<name>] and [branch_targets.<branch>] (ouob-tw/LoopAgentTeams-work#1151), project layer only.
SITE_KEYS = {'url': str, 'production': bool, 'deploy_mode': str, 'deploy': str, 'deploy_source': str,
             'rollback_source': str, 'rollback': str, 'worktree': str, 'legacy_targets': list, 'runbook': str,
             'services': list}  # runbook: every service a --full deploy must switch
SITE_MODES = {'command': ('deploy', 'rollback'), 'runbook': ('runbook', 'rollback')}  # mode: required keys
MODE_ONLY = {'command': ('deploy', 'deploy_source', 'rollback_source'), 'runbook': ('runbook', 'services')}
SITE_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')
SWITCHES = {'merge': 'auto_merge', 'push': 'auto_push', 'deploy': 'auto_deploy'}
TARGET_KEYS = {**dict.fromkeys(SWITCHES.values(), bool), 'site': str, 'require_full_suite': bool, 'source': str,
               'hours': str, 'timezone': str, 'always': list}
# [spend] limits what two advisors may approve in new charges (lat_spend).
SPEND_KEYS = ('per_case_usd', 'per_month_usd')
VERSION = 1
BRANCH_ACTIONS = ('merge', 'push')
DEPLOY_ACTIONS = ('deploy-test', 'deploy-preview', 'deploy-prod')
# The one deploy of a project with [branch_targets], which supersedes these five there.
DEPLOY = 'deploy'
SUPERSEDED = (*BRANCH_ACTIONS, *DEPLOY_ACTIONS)
MAIN_CHECKOUT_ACTIONS = (*DEPLOY_ACTIONS, DEPLOY, 'install-host')
# With release_flow.production_source on, these ship the branch release_branch names (#1039).
SOURCE_ACTIONS = ('deploy-prod', 'install-host')
INSTALL_HOST_WAY = ('install-host never takes --question: fix what the check lists until it says allow; if only '
                    'a missing setting blocks it, ask the user to allow it and name the setting.')
# deploy-preview ships the preview tip, which already passed the gate when it was pushed.
GATE_ACTIONS = ('push', 'deploy-test', 'deploy-prod', 'install-host')
NEEDS_GIT = (*BRANCH_ACTIONS, *MAIN_CHECKOUT_ACTIONS)  # always ask outside a Git repository
SKILLS = Path(__file__).resolve().parents[2]
SUITE_GATE = SKILLS / 'three-tier-testing/scripts/suite-gate.py'
ISSUE_REF = re.compile(r'(?<![\w&/])(?:([\w.-]+/[\w.-]+))?#(\d+)\b')
NO_LOWERCASE = re.compile(r'[^a-z]*')
TRACKER_DOC = 'docs/agents/issue-tracker.md'
TRACKER_REPO = re.compile(r'gh issue\b[^`\n]*?(?<!\S)-R\s+([\w.-]+/[\w.-]+)')
# agy first: an agy session started from a Claude or Codex one inherits their IDs (#945).
SESSION_ENVS = ('ANTIGRAVITY_CONVERSATION_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID')
HUMAN_ANSWERED = ('answered', 'approved')
# Older records head the answer section `## 真人答覆`.
ANSWER_HEADINGS = ('答覆', '真人答覆')
MUST_ASK_WORDS = ('spend', 'delete-user-data')
# Advisors may settle these within may_settle, so they only count when it is empty.
SETTLEABLE_WORDS = ('change-acceptance', 'new-ticket', 'scope-expansion')
DECISION_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')
GRANT_KEYS = ('allow', 'branches')
REPORT_GROUPS = ((('auto',), '依預先授權自動執行'), (('manual',), '人工核准（合併、推送、部署）'),
                 (('advisor',), '參謀代決（合併、推送、部署）'),
                 (('bug-intake', 'appearance-intake'), '免確認開工'), (('grant', 'board'), '設定寫入'),
                 (('preview-notice',), '送預覽站的通知'))
NOTICE_OUTCOMES = {'started': '已告知預計時間', 'succeeded': '完成', 'failed': '失敗'}
HOURS = re.compile(r'((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)')
BOARD_WRITES = 'preauth-writes.jsonl'
# Every deploy of a project, in that project's main checkout .lat, whichever controller did it.
DEPLOY_HISTORY = 'deploy-history.jsonl'
# Commits the user chose to merge but not push, in the main checkout .lat.
HOLDS = 'preauth-holds.json'
ZERO_SHA = re.compile(r'0+')
FULL_SHA = re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
# `do` sets this in the command's environment; the pre-push hook lets an active controller push
# only under a push marker whose branch and commit match what is pushed.
DO_MARKER = 'LAT_PREAUTH_DO'
SHORTEST_COMMIT = 7


@dataclass
class Layer:
    name: str
    location: str
    data: dict = field(default_factory=dict)
    present: bool = False
    note: str = ''  # why the layer does not apply, when it does not
    problems: list = field(default_factory=list)
    # The project layer only: the integration branches the test gate's settings name, and why
    # those could not be read.
    gate: list = field(default_factory=list)
    gate_problem: str = ''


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


def validate(data, where, project=True):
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
            if isinstance(section, dict) and 'worktree' in section and (name != 'deploy-test' or not project):
                problems.append(f'{where} [actions.{name}]: `worktree` is only for [actions.deploy-test] '
                                'in the project layer')
            if isinstance(section, dict) and 'always' in section:
                import lat_preauth_always as standing
                if name not in standing.ACTIONS or not project:
                    problems.append(f'{where} [actions.{name}]: `always` is only for merge, push and deploys in '
                                    'the project layer')
                else:
                    problems += standing.problems(section['always'], f'{where} [actions.{name}]')
    problems += target_problems(data, where, project)
    if 'advisor' in data:
        problems += section_problems(data['advisor'], ADVISOR_KEYS, f'{where} [advisor]')
    if 'unattended' in data:
        problems += unattended_problems(data['unattended'], f'{where} [unattended]')
    if 'spend' in data:
        problems += spend_problems(data['spend'], f'{where} [spend]')
    return problems


def target_problems(data, where, project=True):
    """Problems with [sites] and [branch_targets]."""
    present = [key for key in ('sites', 'branch_targets') if key in data]
    if not present:
        return []
    if not project:
        return [f'{where}: [{key}] belongs in the project layer' for key in present]
    if 'branch_targets' not in data:
        return [f'{where}: [sites] needs [branch_targets] that name the sites']
    sites, targets = data.get('sites', {}), data['branch_targets']
    problems = [f'{where}: [{key}] must be a table' for key, value in
                (('sites', sites), ('branch_targets', targets)) if not isinstance(value, dict)]
    if problems:
        return problems
    for name, site in sites.items():
        problems += site_problems(name, site, f'{where} [sites.{name}]')
    for branch, row in targets.items():
        problems += branch_target_problems(branch, row, sites, f'{where} [branch_targets.{branch}]')
    return problems


def site_problems(name, site, where):
    problems = section_problems(site, SITE_KEYS, where)
    if not isinstance(site, dict):
        return problems
    if not SITE_NAME.fullmatch(name):
        problems.append(f'{where}: a site name takes letters, digits, `.`, `_` and `-`')
    mode = site.get('deploy_mode', 'command')
    if mode not in SITE_MODES:
        return [*problems, f'{where}: `deploy_mode` must be one of {", ".join(SITE_MODES)}']
    problems += [f'{where}: `{key}` is required' for key in ('url', *SITE_MODES[mode]) if key not in site]
    problems += [f'{where}: `{key}` must not be blank' for key, value in site.items()
                 if isinstance(value, str) and not value.strip()]
    other = 'runbook' if mode == 'command' else 'command'
    problems += [f'{where}: `{key}` is for deploy_mode = "{other}", not "{mode}"'
                 for key in MODE_ONLY[other] if key in site]
    problems += [f'{where}: `{key}` must contain {{commit}}, the commit it builds' for key in MODE_ONLY['command']
                 if isinstance(site.get(key), str) and '{commit}' not in site[key]]
    if isinstance(site.get('worktree'), str) and site['worktree'].startswith(('/', '~')):
        problems.append(f'{where}: `worktree` must be a path relative to the main checkout')
    return problems


def branch_target_problems(branch, row, sites, where):
    if not isinstance(row, dict):
        return [f'{where}: must be a table']
    problems = []
    if 'allow' in row:
        problems.append(f'{where}: `allow` is no longer used; set {", ".join(SWITCHES.values())}')
    problems += section_problems({key: value for key, value in row.items() if key != 'allow'}, TARGET_KEYS, where)
    problems += window_problems(row, where)
    if short_branch(branch) != branch or not valid_branch(branch):
        problems.append(f'{where}: name one branch as Git does, without refs/, a remote, spaces or wildcards')
    if ('hours' in row) != ('timezone' in row):
        problems.append(f'{where}: `hours` and `timezone` go together')
    problems += [f'{where}: `{key}` is required (true or false)' for key in SWITCHES.values() if key not in row]
    if row.get('auto_push') is True and branch_name(branch) in RELEASE_BRANCHES:
        problems.append(f'{where}: {PUSH_ASKS}')
    if 'site' not in row:
        if row.get('auto_deploy') is True:
            problems.append(f'{where}: `auto_deploy` = true needs a `site`')
    else:
        if row['site'] not in list(sites):
            problems.append(f'{where}: no [sites.{row["site"]}] in this file')
        if 'require_full_suite' not in row:
            problems.append(f'{where}: `require_full_suite` is required with `site`')
    if 'always' in row:
        import lat_preauth_always as standing
        problems += standing.branch_problems(row['always'], where)
    return problems


@lru_cache(maxsize=None)
def valid_branch(name):
    """Whether Git takes this as one branch's name."""
    try:
        return not name.startswith('-') and subprocess.run(
            ['git', 'check-ref-format', f'refs/heads/{name}'], capture_output=True, timeout=30).returncode == 0
    except ValueError:  # a NUL character
        return False


def exact_remote_tip(top, remote, branch):
    """The commit of exactly refs/heads/<branch> on the remote now, or None. ls-remote takes a pattern, so
    its first line may be another ref."""
    if not remote:
        raise RuntimeError('cannot tell which remote to ask: add an `origin` remote')
    try:
        result = subprocess.run(['git', '-C', str(top), 'ls-remote', remote, f'refs/heads/{branch}'],
                                capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f'cannot read `{branch}` on {remote}: no answer in 30 seconds') from None
    if result.returncode:
        raise RuntimeError(f'cannot read `{branch}` on {remote}: {result.stderr.strip()}')
    rows = (line.split() for line in result.stdout.splitlines())
    return next((row[0] for row in rows if row[1:] == [f'refs/heads/{branch}']), None)


PUSH_ASKS = 'a push to the production branch always asks the user, so `auto_push` must be false'


def branch_targets(layers):
    """The project's [branch_targets], or None while it still uses the five [actions.*] they supersede.
    A table with errors counts as present: nothing falls back to the old permissions."""
    if not layers[0].present or 'branch_targets' not in layers[0].data:
        return None
    return section(layers[0], ('branch_targets',)) or {}


def superseded_refusal(layers, action):
    """Why this project does not take this deploy action, or None."""
    if branch_targets(layers) is None:
        return (f'`{DEPLOY}` needs [branch_targets] and [sites] in the project layer {layers[0].location}; this '
                f'project still uses {", ".join(DEPLOY_ACTIONS)}') if action == DEPLOY else None
    return (f'this project uses [branch_targets], which replaced `{action}`; run --action {DEPLOY} --branch '
            '<branch> --commit <sha>') if action in DEPLOY_ACTIONS else None


def residual_warnings(layers):
    """The project's leftover sections that [branch_targets] made void."""
    if branch_targets(layers) is None:
        return []
    return [f'[actions.{name}] in {layers[0].location} has no effect: [branch_targets] replaced it; remove it'
            for name in SUPERSEDED if section(layers[0], ('actions', name)) is not None]


def production_push_problems(top, layer):
    """validate() knows main and master; the release flow may name another production branch."""
    rows = section(layer, ('branch_targets',)) if layer.present else None
    pushed = [branch for branch, row in (rows or {}).items() if isinstance(row, dict) and row.get('auto_push') is True]
    if not pushed or top is None:
        return []
    try:
        flow = load_suite_gate().release_flow_of(top, 'HEAD')
    except (OSError, RuntimeError, ValueError):
        return []  # The push check reports it, and asks.
    return [f'project layer {layer.location} [branch_targets.{branch}]: {PUSH_ASKS}' for branch in pushed
            if flow and branch_name(branch) == branch_name(flow['production'])
            and branch_name(branch) not in RELEASE_BRANCHES]


def spend_problems(section, where):
    if not isinstance(section, dict):
        return [f'{where}: must be a table']
    problems = [f'{where}: unknown key `{key}`' for key in section.keys() - {*SPEND_KEYS, 'source'}]
    problems += [f'{where}: `{key}` must be a dollar amount of 0 or more' for key in SPEND_KEYS
                 if key in section and (type(section[key]) not in (int, float)
                                        or not 0 <= section[key] <= 1_000_000)]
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
                kind is list and key != 'always' and not all(isinstance(item, str) for item in value)):
            expected = {bool: 'true or false', list: 'a list of strings', str: 'a string',
                        int: 'a whole number'}[kind]
            problems.append(f'{where}: `{key}` must be {expected}')
    return problems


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
    layer = Layer(name, str(path))
    try:
        content = path.read_bytes()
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
    return layer, validate(layer.data, f'{name} layer {path}', name == 'project')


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
        problems += production_push_problems(top, project)
    global_layer, more = file_layer('global', global_path())
    project.problems, global_layer.problems = problems, more
    if top:
        project.gate, project.gate_problem = gate_branches(top)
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
    alone. With [branch_targets] the five actions they supersede have no settings here, from
    any layer (branch_settings has them)."""
    if action in SUPERSEDED and branch_targets(layers) is not None:
        return {}
    effective = resolve(layers, ('actions', action), ACTION_KEYS)
    project = section(layers[0], ('actions', action)) if layers[0].present else None
    for key in PROJECT_ONLY_KEYS:
        effective.pop(key, None)
        if project and key in project:
            effective[key] = (project[key], 'project', project.get('source'))
    return effective


def branch_settings(layers, action, branch):
    """What action_settings gives, for merge, push or deploy of `branch` under [branch_targets]. A branch
    not listed there counts as a switch that is off."""
    row = section(layers[0], ('branch_targets', branch or '')) or {}
    source = row.get('source')
    effective = {key: (row[key], 'project', source) for key in ('hours', 'timezone') if key in row}
    return dict(effective, allow=(row.get(SWITCHES[action]) is True, 'project', source),
                **(dict(branches=([branch], 'project', source)) if action in BRANCH_ACTIONS and branch else {}))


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


def linked_checkout_problems(top):
    """A release replaces the board and records beside this checkout, so only the main one."""
    common = git(top, 'rev-parse', '--git-common-dir')
    if common and (top / common).resolve().parent == top.resolve():
        return []
    return [('condition', f'{top} is not the main checkout',
             'run the check and the action from the main checkout')]


def main_checkout_problems(top, branch, redeploy=False):
    """Deploy and install run only in the main checkout at the integration branch's tip.
    Each problem is a (kind, reason) pair; the kinds are REASON_KINDS."""
    if top is None:
        return [('error', 'not in a Git repository')]
    reasons = []
    reasons += linked_checkout_problems(top)
    if not branch:
        return reasons + [('condition', 'integration branch unknown (the round ledger names '
                                        'none and no layer sets integration_branch)')]
    head = git(top, 'rev-parse', 'HEAD')
    tip = git(top, 'rev-parse', '--verify', '--quiet', f'refs/heads/{branch}')
    if tip is None:
        reasons.append(('condition', f'integration branch `{branch}` does not exist'))
    elif head != tip and redeploy:
        reasons.append(('rollback', f'HEAD is an earlier production version, not the tip of `{branch}`; '
                                    'redeploying it is a rollback'))
    elif head != tip:
        reasons.append(('condition', f'HEAD is not the tip of integration branch `{branch}`',
                        f'check out the tip of `{branch}` in the main checkout, then check '
                        'again'))
    return reasons


def worktree_path(top, named):
    """The folder `actions.deploy-test.worktree` names; a relative one starts at the main checkout."""
    path = Path(named).expanduser()
    return (path if path.is_absolute() else shared_lat_dir(top).parent / path).resolve()


def named_worktree(layers, top):
    named = action_settings(layers, 'deploy-test').get('worktree')
    return None if named is None else worktree_path(top, str(named[0]))


def head_folder(action, workspace, top):
    """The checkout whose HEAD an action means: the named worktree for deploy-test, else `top`."""
    if action == 'deploy-test':
        named = action_settings(load_layers(workspace)[0], action).get('worktree')
        if named:
            return worktree_problems(top, named[0], None)[0] or top
    return top


def worktree_problems(top, named, branch, site=None):
    """(the worktree deploy-test, or `site`, deploys from, or None when `named` is not one of this
    project, problems): it must be a worktree root of the same repository, clean and, for deploy-test, at
    the integration branch's tip. A site's own command checks the approved commit out there; its worktree
    is never the main checkout."""
    label, what = ((f'sites.{site}.worktree', f'site `{site}` worktree') if site
                   else ('actions.deploy-test.worktree', 'deploy-test worktree'))
    named = str(named)  # another type is a settings error the check reports
    path = worktree_path(top, named)
    fix = (f'set {label} to the root of a worktree of this project '
           '(`git worktree list`), then check again')
    root = git(path, 'rev-parse', '--show-toplevel') if named.strip() and path.is_dir() else None
    if root is None:
        return None, [('condition', f'{what} `{named}` is not a worktree', fix)]
    if Path(root).resolve() != path:
        return None, [('condition', f'{what} `{path}` is a folder inside a worktree', fix)]
    ours, theirs = ((where / (git(where, 'rev-parse', '--git-common-dir') or '')).resolve()
                    for where in (top, path))
    if ours != theirs:
        return None, [('condition', f'{what} `{path}` belongs to another repository', fix)]
    # Never tell anyone to move or clean the main checkout: leaving it alone is why this is set.
    main = path == shared_lat_dir(top).parent.resolve()
    here = f'`{path}` (the main checkout)' if main else f'`{path}`'
    elsewhere = (f'set {label} to another worktree of this project, leaving the main '
                 'checkout as it is, then check again')
    problems = []
    if site:
        if main:
            problems.append(('condition', f'{what} {here} must be a separate worktree', elsewhere))
    elif not branch:
        problems.append(('condition', 'integration branch unknown (the round ledger names none and '
                                      'no layer sets integration_branch)'))
    elif (tip := git(path, 'rev-parse', '--verify', '--quiet', f'refs/heads/{branch}')) is None:
        problems.append(('condition', f'integration branch `{branch}` does not exist'))
    elif (head := git(path, 'rev-parse', 'HEAD')) != tip:
        problems.append(('condition', f'{what} {here} is at {str(head)[:12]}, not at the '
                                      f'tip of `{branch}` ({tip[:12]})',
                         elsewhere if main else f'run `git -C {shlex.quote(str(path))} checkout --detach '
                                                f'{branch}`, then check again'))
    if git(path, 'status', '--porcelain', '--untracked-files=all') != '':
        problems.append(('condition', f'{what} {here} has uncommitted changes',
                         elsewhere if main else f'commit or remove them in {path}, then check again'))
    return path, problems


def production_branches(layers):
    """{branch: site} of the [branch_targets] rows that deploy to a production site."""
    sites = section(layers[0], ('sites',)) or {}
    return {branch: row['site'] for branch, row in (branch_targets(layers) or {}).items()
            if (sites.get(row.get('site')) or {}).get('production') is True}


def release_branch(layers, main):
    """(the branch production ships from, its production site): the branch [branch_targets] gives a
    production site, or None when none has one: then nothing ships as a new version. A project without
    [branch_targets] ships `main`, the release flow's production branch (site None). ValueError when
    several branches have one."""
    bound = production_branches(layers)
    if len(bound) > 1:
        raise ValueError('cannot tell which branch production ships from: [branch_targets] gives '
                         f'{", ".join(f"`{name}`" for name in bound)} a production site')
    if bound:
        return next(iter(bound.items()))
    sites = section(layers[0], ('sites',)) or {}
    production = [name for name, site in sites.items() if site.get('production') is True]
    return None if branch_targets(layers) is not None else main, production[0] if len(production) == 1 else None


NO_RELEASE_BRANCH = 'no branch in [branch_targets] deploys to the production site, so there is none to release from'


def lacks_main_problems(top, flow, remote, branch, released, version):
    """Why `version` may take back a hotfix: production ships from `branch`, which is not the release
    flow's production branch, and `version` lacks that one's remote tip, `released`."""
    main = flow['production']
    if released and is_ancestor(top, released, version):
        return []
    return [('condition', f'{version[:12]} does not contain the latest remote `{main}` (a hotfix may be on it)',
             f'merge `{main}` into `{flow["integration"]}` (after `git fetch {remote}`) and send it through '
             f'`{branch}` again')]


def past_main(top, layers, version):
    """(release_flow, remote, a branch other than its production one that has a production site), or
    None: only there can a version take back a hotfix on the production branch."""
    bound = production_branches(layers)
    _, flow, remote = release_flow(top, version) if bound else (None, None, None)
    return next(((flow, remote, name) for name in bound if flow and name != flow['production']), None)


def install_hotfix_problems(top, layers, version):
    """lacks_main_problems for an install-host from the integration branch (source switch off)."""
    try:
        if not (found := past_main(top, layers, version)):
            return []
        flow, remote, branch = found
        return lacks_main_problems(top, flow, remote, branch,
                                   exact_remote_tip(top, remote, flow['production']), version)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'release flow check failed: {error}')]


def release_source(top):
    """(suite gate, release_flow, remote) when production ships only from the remote release
    branch (release_branch), else None. The switch is `release_flow.production_source` as committed on the local
    integration branch, so an old or hotfix commit is judged by today's setting. Raises like
    the gate; ValueError for a value that is not true or false."""
    try:
        own = json.loads((top / '.suite-gate.json').read_text())
    except FileNotFoundError:
        return None
    if not isinstance(own, dict) or own.get('release_flow') is None:
        return None  # the main checkout is on the integration branch, which has the setting
    gate, flow, remote = release_flow(top, 'HEAD')
    if not flow:
        return None
    registry = gate.base_registry(top, f'refs/heads/{flow["integration"]}') or {}
    on = (registry.get('release_flow') or {}).get('production_source', False)
    if type(on) is not bool:
        raise ValueError('release_flow.production_source must be true or false')
    return (gate, flow, remote) if on else None


def source_problems(top, action, version, released, production, target):
    """Why `version` may not ship while the source switch is on; `released` is the remote tip of
    `production`, the release branch. An earlier successfully deployed commit of that branch is a rollback."""
    if released is None:
        return [('condition', f'the remote has no `{production}` branch to release from')]
    if version == released:
        return []
    short = f'{version[:12]} is not the tip of the remote `{production}` ({released[:12]})'
    if is_ancestor(top, version, released) and deployed_to_production(top, version, target):
        if action == 'deploy-prod':
            return [('rollback', f'{short}; it is an earlier production version, so deploying it '
                                 'is a rollback')]
        return [('condition', f'{short}; an earlier release\'s skills come back with the board and '
                              'host files through `scripts/release.py rollback` under '
                 + ('`--action deploy --rollback`' if isinstance(target, SiteHistory) else 'deploy-prod'))]
    return [('condition', short, f'release from the remote `{production}` tip, or get the '
                                 f'commit onto `{production}` first')]


def session_records(top, sid=None):
    """LAT 2 session records of the repository `top` is in, or of every one when it is None."""
    root = session_path('codex', 'lookup').parent
    paths = ([session_path(client, sid) for client in CLIENTS] if sid
             else sorted(root.glob('*.json')))
    for path in paths:
        try:
            record = json.loads(path.read_text())
            if (record.get('version') == 2 and record.get('client') in CLIENTS
                    and (not sid or record.get('session_id') == sid)
                    and (top is None or shared_lat_dir(Path(record['workspace'])).resolve()
                         == shared_lat_dir(top).resolve())):
                yield record
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue


def current_round(top, session, *, active=True):
    matches = list(session_records(top, session))
    if len(matches) != 1:
        raise Refused(f'no unique session record for {session} in {top}; check --controller-workspace')
    record = matches[0]
    if active and record.get('status') != 'active':
        raise Refused(f'session {session} is not active')
    return record, record.get('round', 1)


def round_ledger(top, session):
    if not session or not top:
        return None
    for record in session_records(top, session):
        if record.get('status') == 'active' and record.get('ledger'):
            from lat_ledger import read
            return read(Path(record['ledger']))


def session_name(top, session):
    return next((r.get('agent') for r in session_records(top, session)
                 if r.get('status') == 'active'), None) if session else None


GATE_REGISTRY = '.suite-gate.json'


def gate_branches(top):
    """([(integration branch, the setting naming it)], problem) of the test gate's settings in this
    checkout, or in the main one where it has none. Both formats of the file name them alike, so
    this needs no gate: the hooks ask before every Git command."""
    text = None
    for folder in dict.fromkeys((Path(top), shared_lat_dir(top).parent)):
        with suppress(FileNotFoundError):
            text = (folder / GATE_REGISTRY).read_bytes()
            break
    if text is None:
        return [], ''
    try:
        data = json.loads(text)
    except ValueError as error:
        return [], f'{GATE_REGISTRY} cannot be read ({error}), so its integration_branch is unknown'
    data = data if isinstance(data, dict) else {}
    flow = data.get('release_flow')
    found = []
    for name, value in (('integration_branch', data.get('integration_branch')),
                        ('release_flow.integration', flow.get('integration') if isinstance(flow, dict) else None)):
        if value is None:
            continue
        if not isinstance(value, str) or not value.strip():
            return found, f'{GATE_REGISTRY} {name} must be a branch name'
        found.append((value, f'{GATE_REGISTRY} {name}'))
    return found, ''


def integration_claims(ledger, layers):
    """Every setting that names the integration branch, as (branch, setting), the authority first:
    the test gate's settings, the round ledger, then the pre-authorization layers, narrowest first.
    The project layer does not hide what the global one says."""
    claims = list(layers[0].gate)
    branch = ledger.get('integration_branch') if ledger else None
    if isinstance(branch, str) and branch:
        claims.append((branch, 'the round ledger'))
    for layer in layers:
        # Any other type is a settings problem, which every check reports first.
        if layer.present and isinstance(layer.data.get('integration_branch'), str):
            claims.append((layer.data['integration_branch'], f'{layer.name} integration_branch'))
    return claims


def integration_conflict(ledger, layers):
    """Why the integration branch cannot be told: two settings name different ones, or the test
    gate's cannot be read. None when they agree. No setting silently wins over another."""
    if layers[0].gate_problem:
        return layers[0].gate_problem
    claims = integration_claims(ledger, layers)
    if len({branch for branch, _ in claims}) < 2:
        return None
    return ('the integration branch is set to different branches: '
            + ', '.join(f'`{branch}` in {source}' for branch, source in claims))


CONFLICT_FIX = (f'make them name one branch: {GATE_REGISTRY} integration_branch decides, leave integration_branch '
                'out of preauth.toml to inherit it, and align a round ledger with `lat.py ledger '
                "align-branch --reason '<why>'`")


def integration_branch(ledger, layers):
    """(branch, where it came from) or None when nothing names it (integration_claims).
    Refused while the settings disagree."""
    if conflict := integration_conflict(ledger, layers):
        raise Refused(f'{conflict}; {CONFLICT_FIX}')
    return next(iter(integration_claims(ledger, layers)), None)


def with_branch(ledger, layers):
    """The round ledger, naming the integration branch it inherits when it has none of its own."""
    found = ledger and not ledger.get('integration_branch') and integration_branch(ledger, layers)
    return dict(ledger, integration_branch=found[0]) if found else ledger


def conflict_refusal(workspace, session):
    """The refusal of `do` while the settings disagree on the integration branch; no answer
    waives it. The ledger is the one evaluate() reads."""
    layers, _, top, _ = load_layers(Path(workspace or Path.cwd()))
    if top is None:
        return None
    conflict = integration_conflict(round_ledger(top, session), layers)
    return Refused(f'{conflict}; the command was not run. To fix it, {CONFLICT_FIX}') if conflict else None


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


def commit_refs(text, known):
    """The ticket references in a commit message as {(repo lowercased or '', number)}. A
    qualified `owner/repo#N` whose two names have no lowercase letter (CRLF/PKCS#8, TCP/IP#1)
    is a format name, not a ticket, unless its repo is one of the `known` repos (lowercased):
    it is skipped whole, so its #N is not read as a bare one. The shape is judged before
    lowercasing."""
    return {(repo.lower(), number) for repo, number in ISSUE_REF.findall(text)
            if not (repo and NO_LOWERCASE.fullmatch(repo) and repo.lower() not in known)}


def known_repos(own, *ticket_sets):
    """Repos a ticket may legitimately be written against: the own tracker and every repo a
    ledger ticket names."""
    return {repo for repo in (own, *(r for tickets in ticket_sets for r, _ in tickets)) if repo}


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
    """(file name, ledger) for each verified LAT ledger of this repo."""
    for path in sorted((shared_lat_dir(top) / 'v2/ledgers').glob('*.json')):
        from lat_ledger import read
        try:
            yield path.name, read(path)
        except (ValueError, OSError):
            continue  # Unverified snapshots never supply evidence.


def unpushed_commit_problems(top, version, ledger, branch=None):
    """Commits the remotes lack must each reference a ticket that is on a work ledger of this
    repo (`ledger`, this round's, or any in `.lat/v2/ledgers/`). A ticket-less merge passes as a
    sync merge when each parent is on a remote or an unpushed commit that passed, and at least
    one parent is such an unpushed commit.
    A commit with no ticket text whose ticket is still known (derived_tickets) is the agent's to
    reword; the rest need the user.
    Returns (problems, found): each problem a (kind, reason[, fix]) tuple; `found` maps the file
    name of each other ledger to the ticket numbers that were found only there."""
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
    known = known_repos(own, own_tickets, *(tickets for _, tickets in others))
    foreign, passed, found, reword = [], set(), {}, []

    def on_ledger(ref):
        return any(is_round_ticket(ref, tickets, own)
                   for tickets in (own_tickets, *(tickets for _, tickets in others)))

    derived = derived_tickets(top, version, entries, on_ledger, ledger, branch, own, known)
    for sha, parents, subject, body in entries:  # parents before children
        refs = commit_refs(body, known)
        elsewhere = set()
        for ref in refs:
            if is_round_ticket(ref, own_tickets, own):
                continue
            home = next((name for name, tickets in others if is_round_ticket(ref, tickets, own)), None)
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
        elif not refs and not sync_merge and len(derived.get(sha, ())) == 1:
            ticket, source = next(iter(derived[sha].items()))
            reword.append(f'{sha[:12]} "{subject}" (ticket {ticket_name(ticket)} from {source})')
            passed.add(sha)
        elif not refs and not sync_merge:
            foreign.append(f'{sha[:12]} "{subject}" (no ticket)')
        else:
            passed.add(sha)
    problems = [('condition', 'unpushed commits whose message lacks the ticket they belong to: '
                 + '; '.join(reword), 'reword each listed commit to cite its ticket (for example '
                 '`git rebase -r --exec` or an interactive reword of the unpushed range), then '
                 'check again')] if reword else []
    if foreign:
        problems.append(('no-ticket', 'unpushed commits with no ticket, or a ticket on no LAT '
                                      'ledger in this repo: ' + '; '.join(foreign)))
    return problems, found


def derived_tickets(top, version, entries, on_ledger, ledger, branch, own, known):
    """{sha: {ticket: source}} for unpushed commits whose ticket is known without their own
    message: a merge on the pushed line's first-parent history whose ledger tickets are its
    only ones brought them in (`M^2 --not M^1`),
    or the pushed branch is a ledger row's branch or carries one ledger ticket number in its
    name and the commit is not on the integration branch."""
    unpushed = {sha for sha, *_ in entries}
    derived = {}
    integration = (ledger or {}).get('integration_branch')
    # Only merges on the pushed line's own first-parent history bring a feature in.
    mainline = set((git(top, 'rev-list', '--first-parent', version, '--not', '--remotes')
                    or '').split())
    for sha, parents, _, body in entries:
        parents = parents.split()
        refs = commit_refs(body, known)
        if len(parents) != 2 or not refs or not all(on_ledger(ref) for ref in refs):
            continue
        if sha not in mainline:
            continue  # e.g. the integration branch merged into a feature: not what it brought in
        brought = git(top, 'rev-list', parents[1], '--not', parents[0])
        for commit in set((brought or '').split()) & unpushed:
            for ref in refs:
                derived.setdefault(commit, {}).setdefault(ref, f'merge {sha[:12]}')
    if not branch or not integration or branch == integration:
        return derived
    rows = round_tickets(dict(items=[item for item in (ledger or {}).get('items') or []
                                     if isinstance(item, dict) and item.get('branch') == branch]))
    named = {('', number) for number in re.findall(r'(?<![\d.])(\d+)(?![\d.])', branch)}
    named = {ref for ref in named if on_ledger(ref)}
    tickets = rows or named
    if len(tickets) != 1:
        return derived
    ticket = next(iter(tickets))
    mine = git(top, 'rev-list', version, '--not', f'refs/heads/{integration}', '--remotes')
    for commit in set((mine or '').split()) & unpushed:
        derived.setdefault(commit, {}).setdefault(ticket, f'branch {branch}')
    return derived


def load_suite_gate():
    spec = importlib.util.spec_from_file_location('suite_gate', SUITE_GATE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def gate_problems(top, version, release=False):
    """Every registered full suite needs a passing record for the version's content: the
    suite gate's own pre-push check, which reads the gate's records and never runs a test.
    Each problem is a (kind, reason) pair."""
    try:
        gate = load_suite_gate()
        registry = gate.release_registry(top, version) if release else gate.load_registry(top) or {}
        lacking = gate.lacking_full_suites(top, version, registry)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'full-suite gate check failed: {error}')]
    return [('condition', f'no passing full-suite record for {version[:12]}: '
                          f'{suite["command"]} (in {suite["cwd"]})', FULL_SUITE_FIX)
            for suite in lacking]


def gated_branch(top, version, branch):
    """Whether a push to `branch` needs every full suite: main, or a release-flow preview or
    production branch."""
    try:
        flow = release_flow(top, version)[1]
    except (OSError, RuntimeError, ValueError):
        return False  # release_flow_problems reports it
    return bool(flow) and branch in (flow['preview'], flow['production'])


def install_gate_problems(top, version):
    """Check the install target using the same scoped evidence as the skill installer."""
    try:
        gate = load_suite_gate()
        folders = list(gate.skill_folders(top, version).values())
        if not folders:
            return gate_problems(top, version), None
        _, lacking = gate.lacking_folder_suites(top, gate.base_registry(top, version) or {},
                                                folders, version)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'full-suite gate check failed: {error}')], None
    why = {'failed': 'the latest run of this content failed', 'missing': 'no run of this content'}
    problems = []
    for folder, suite, result in lacking:
        if suite is None:
            problems.append(('error', f'registered full-suite scopes do not cover every file in {folder}'))
        else:
            problems.append(('condition', f'no passing full-suite record for {version[:12]}: '
                            f'{suite["command"]} (in {suite["cwd"]}; skill folder {folder}: '
                            f'{why[result]})', FULL_SUITE_FIX))
    return problems, folders


def resolve_version(top, ref):
    return git(top, 'rev-parse', '--verify', '--quiet', f'{ref}^{{commit}}') if top else None


def is_ancestor(top, older, newer):
    """Whether `older` is `newer` or one of its ancestors; False when either is unknown."""
    return git(top, 'merge-base', '--is-ancestor', older, newer) is not None


class SiteHistory(NamedTuple):
    """Stands for a site wherever the deploy history takes a target: which entries are deploys to it.
    Older deploy-prod entries count when `legacy_targets` lists their target, or, when they name none, for the
    project's only production site."""
    name: str
    legacy: tuple
    sole_production: bool

    def has(self, entry):
        if entry.get('action') == DEPLOY:
            return entry.get('site') == self.name
        if entry.get('action') != 'deploy-prod':
            return False
        target = entry.get('target')
        return self.sole_production if target is None else target in self.legacy


def site_history(layers, name):
    sites = section(layers[0], ('sites',)) or {}
    production = [key for key, site in sites.items() if site.get('production')]
    return SiteHistory(name, tuple(sites[name].get('legacy_targets', ())), production == [name])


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
    site = isinstance(target, SiteHistory)
    try:
        entries = [entry for entry in read_deploy_history(top)
                   if (target.has(entry) if site else entry.get('action') == action)]
    except FileNotFoundError:
        return None, [], f'no deploy history ({deploy_history_path(top)})'
    except (OSError, UnicodeDecodeError, ValueError) as error:
        return None, [], f'deploy history unreadable ({error})'
    same = entries if site else [entry for entry in entries if entry.get('target') == target]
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
        summaries = load_suite_gate().affected_summaries('post-merge', tree)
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


def deploy_suite_problems(top, version, plan, row, basis, fixes):
    """The tests a deploy still needs: every registered full suite of the commit, or, when its branch sets
    require_full_suite = false, the post-merge affected tests since the site's last full deploy."""
    full = plan.mode == 'hotfix' or row.get('require_full_suite') is not False
    affected = []
    if not full:
        affected, covered = affected_deploy_problems(top, version, DEPLOY, plan.history)
        if not affected:
            basis.append('no full suite needed: ' + covered)
            return []
    problems = gate_problems(top, version, release=True)
    if not problems:
        basis.append(f'every registered full suite passed for {version[:12]}')
    elif affected:
        fixes.append(affected_run_step(top, version, DEPLOY, plan.history))
        return [('condition', f'the post-merge affected tests do not cover this deploy: {reason}; a full suite is '
                              'required', FULL_SUITE_FIX) for reason in affected] + problems
    return problems


def covered_commits(row, *, require_attestation=False):
    commits = row['evidence'].get('commit') or []
    repaired = set()
    if require_attestation:
        # A patch-id repair restores reachability. QA coverage requires a claim about the exact commit.
        for entry in row.get('history', []):
            if swap := entry.get('replaced_commit'):
                old, new = swap
                repaired.discard(old)
                if entry['introduced_commit']:
                    repaired.add(new)
            repaired.difference_update(entry.get('added', {}).get('commit', []))
    explicit = [sha for sha in commits if sha not in repaired]
    if not commits or row.get('covers_candidate'):
        explicit.append(row.get('candidate'))
    return explicit


def row_covers(row, version, *, require_attestation=False):
    return any(sha and version.startswith(sha) for sha in covered_commits(row, require_attestation=require_attestation))


def open_findings(top, ledger, row):
    """The unresolved 甲 and 乙 findings on any row of this row's ticket."""
    from lat_ledger import ticket_ref
    ticket = ticket_ref(top, row['ticket'])
    ids = {r['id'] for r in ledger['items']
           if r['status'] != 'cancelled' and ticket_ref(top, r['ticket']) == ticket}
    return [('condition', f"Resolve problem {problem['id']} with ledger problem-update",
             'fix the finding, then record it with `lat.py ledger problem-update`')
            for problem in ledger['problems']
            if problem['row'] in ids and problem['level'] in ('甲', '乙') and not problem['resolution']]


def hotfix_review_problems(top, version, ledger):
    """What the review of a hotfix still lacks: a done impl row covering the version with its
    independent final review, and no open blocking finding on that ticket."""
    from lat_ledger import reviewed
    rows = [row for row in (ledger or {}).get('items', []) if row['stage'] == 'impl'
            and row['status'] == 'done' and row_covers(row, version)]
    if not any(reviewed(ledger, row, version) for row in rows):
        return [('condition', f'the hotfix {version[:12]} needs an independent final review',
                 f'{HOTFIX_REVIEW} with `lat.py ledger review-result`')]
    return [found for row in rows for found in open_findings(top, ledger, row)]


HOTFIX_REVIEW = 'Record an independent final review of the hotfix commit'


def release_flow(top, commit):
    """(suite gate, release_flow or None, remote) for a repository; raises like the gate."""
    gate = load_suite_gate()
    return gate, gate.release_flow_of(top, commit), gate.default_remote(top)


def release_reasons(top, gate, flow, remote, version, ledger, route, why):
    """The reasons of a push that releases `version`: what the user confirms (the `release`
    kind, shown on the card) and, for a hotfix, the review it still lacks."""
    released = gate.remote_tip(top, remote, flow['production'])
    log = git(top, 'log', '--format=%B', f'{released}..{version}') or ''
    tickets = sorted({int(number) for _, number in ISSUE_REF.findall(log)})
    head = (f'release: hotfix (急修) {version[:12]}: {why}; the user\'s yes approves it as a hotfix'
            if route == 'hotfix' else
            f'release: a new version on `{flow["production"]}`, {version[:12]}, which the user confirms')
    reasons = [('release', head + '; tickets: '
                + (', '.join(f'#{n}' for n in tickets) or 'none named'))]
    reruns = gate.rerun_passes(top, version, gate.release_registry(top, version))
    if reruns:
        reasons.append(('release', 'release: passed only on a rerun: ' + ' | '.join(reruns)))
    changed = git(top, 'diff', '--name-only', released, version, '--', 'skills') or ''
    skills = sorted({'/'.join(path.split('/')[:3]) for path in changed.splitlines()})
    if skills:
        reasons.append(('release', 'release: skill changes that only tests checked: '
                        + ', '.join(skills)))
    if route == 'hotfix':
        reasons += hotfix_review_problems(top, version, ledger)
    return reasons


def release_flow_problems(top, version, branch, ledger):
    """The reasons the release flow adds to a push of `version` to `branch`."""
    try:
        gate, flow, remote = release_flow(top, version)
        if not flow or branch not in (flow['preview'], flow['production']):
            return []
        failed = [('condition', why) for why in
                  gate.twice_failed_problems(top, version, gate.release_registry(top, version))]
        if branch == flow['preview']:
            return failed + [('condition', why) for why in
                             gate.preview_problems(top, flow, version, remote)]
        route, why = gate.production_route(top, flow, version, remote)
        if route == 'refused':
            return failed + [('condition', why)]
        return failed + release_reasons(top, gate, flow, remote, version, ledger, route, why)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'release flow check failed: {error}')]


def preview_deploy_problems(top, version):
    try:
        gate, flow, remote = release_flow(top, version)
        if not flow:
            return [('condition', 'deploy-preview needs release_flow in .suite-gate.json')]
        tip = gate.remote_tip(top, remote, flow['preview'])
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'release flow check failed: {error}')]
    if version != tip:
        return [('condition', f'{version[:12]} is not the tip of the remote `{flow["preview"]}` '
                              f'({tip[:12] if tip else "no such branch"}); push it there first')]
    return []


@dataclass
class DeployPlan:
    """What `deploy <branch> <site> <commit>` would do. `problems` say it may not ship at all: no answer
    waives them. `asks` are the reasons the user may answer for."""
    branch: str
    site: str = None
    settings: dict = field(default_factory=dict)
    mode: str = 'normal'  # or rollback, hotfix
    version: str = None
    folder: Path = None  # where the command runs
    command: str = None  # command mode: the configured command for this commit
    source: bool = False  # it is the *_source command, which installs the skills too
    history: SiteHistory = None
    problems: list = field(default_factory=list)
    asks: list = field(default_factory=list)
    basis: list = field(default_factory=list)
    stages: tuple = ()  # the release flow's branches, first to last
    locks: bool = False  # a site this branch shares with an earlier one: the deploy locks it (lat_site_locks)

    @property
    def runbook(self):
        return self.settings.get('deploy_mode') == 'runbook'

    @property
    def production(self):
        return self.settings.get('production') is True


def site_stages(top, layers, ledger=None):
    """(integration, preview, production): the order in which branches may replace each other on a shared
    site. Read from the integration branch, so it is today's, whatever commit is deployed."""
    found = integration_branch(ledger, layers)
    ref = f'refs/heads/{found[0]}' if found else None
    flow = release_flow(top, ref if ref and resolve_version(top, ref) else 'HEAD')[1] if top else None
    flow = flow or dict(integration='dev', preview='preview', production='main')
    return found[0] if found else flow['integration'], flow['preview'], flow['production']


def deploy_plan(top, layers, ledger, branch, commit, mode=None):
    """The DeployPlan. Without a `mode` (a question card names none) a commit that the branch may not
    ship now is read as the rollback or the hotfix it would have to be."""
    plan = DeployPlan(branch, mode=mode or 'normal')

    def no(reason, fix, kind='condition'):
        plan.problems.append((kind, reason, fix))
        return plan

    sites = section(layers[0], ('sites',)) or {}
    row = branch_targets(layers).get(branch)
    if row is None:
        return no(f'[branch_targets] does not list `{branch}`', 'name a branch listed there with --branch')
    plan.version = version = resolve_version(top, commit) if commit else None
    if version is None:
        return no(f'cannot resolve the commit to deploy (`{commit}`)', 'give a --commit that exists', 'error')
    try:
        gate, flow, remote = release_flow(top, version)
        main = flow['production'] if flow else None
        released = exact_remote_tip(top, remote, main) if flow else None
        production = [name for name, site in sites.items() if site.get('production')]
        plan.site = row.get('site')
        if not plan.site and len(production) == 1 and (mode == 'hotfix' or mode is None and branch == main):
            plan.site, plan.mode, mode = production[0], 'hotfix', 'hotfix'
        if not plan.site:
            return no(f'`{branch}` has no site in [branch_targets.{branch}], so it deploys nowhere',
                      'deploy a branch that has a site')
        plan.settings = settings = sites[plan.site]
        plan.history = site_history(layers, plan.site)
        deployed = deployed_to_production(top, version, plan.history)
        found = integration_branch(ledger, layers)
        integrating = branch == (found[0] if found else flow and flow['integration'])
        tips = [git(top, 'rev-parse', '--verify', '--quiet', f'refs/heads/{branch}')] if integrating else []
        if version not in tips and (remote or not integrating):
            tips.append(exact_remote_tip(top, remote, branch))
        tips = [tip for tip in tips if tip]
        plan.stages = site_stages(top, layers, ledger)
        import lat_site_locks as site_locks
        if sharing := site_locks.shared_sites(branch_targets(layers)).get(plan.site):
            plan.locks = site_locks.may_hold(branch, plan.stages) and site_locks.rank(branch, plan.stages) > min(
                site_locks.rank(name, plan.stages) for name in sharing)
            if held := site_locks.SiteLocks(shared_lat_dir(top), plan.stages).problem(plan.site, branch):
                no(*held)
        # A hotfix is a way round only for a site the production branch does not itself deploy to. Names are
        # compared as Git does: `Main` is not `main`.
        around = bool(flow and plan.production and main not in {
            name for name, other in branch_targets(layers).items() if other.get('site') == plan.site})
        stale = lacks_main_problems(top, flow, remote, branch, released, version) if (
            flow and plan.production and branch != main) else []
        # The branch's own tip is a rollback too once a hotfix that it lacks has shipped over it.
        if mode is None and (version not in tips or stale):
            plan.mode = 'rollback' if deployed else 'hotfix' if around and version == released else 'normal'
        short, where = version[:12], f'site `{plan.site}`'
        if plan.mode == 'rollback':
            if not deployed:
                no(f'{short} has no full successful deploy to {where} in the deploy history, so it is no rollback',
                   'give the commit of an earlier full deploy to that site')
            if not any(is_ancestor(top, version, tip) for tip in (*tips, released) if tip):
                no(f'{short} is not in the history of `{branch}`' + (f' or the remote `{main}`' if main else ''),
                   'give a commit of that branch')
            plan.asks.append(('rollback', f'{short} is an earlier version of {where}; deploying it is a rollback'))
        elif plan.mode == 'hotfix':
            if not around:
                no(f'--hotfix is for a production site whose branch is not the production branch; {where} is not one',
                   'deploy its branch without --hotfix')
            else:
                plan.problems += hotfix_deploy_problems(top, gate, main, released, version, ledger)
        else:
            if version not in tips:
                now = f' ({tips[0][:12]})' if tips else ''
                no(f'{short} is not the tip of ' + (f'`{branch}`{now}, here or on the remote' if integrating
                                                    else f'the remote `{branch}`{now}'),
                   f'deploy the tip of `{branch}`' + ('' if integrating else ', or push the commit there first')
                   + '; an earlier deployed version needs --rollback')
            plan.problems += stale
        if not plan.runbook:
            plan.source = bool(release_source(top)) and (
                'rollback_source' if plan.mode == 'rollback' else 'deploy_source') in settings
    except (OSError, RuntimeError, ValueError) as error:
        return no(f'deploy check failed: {error}', 'fix what it names, then check again', 'error')
    if plan.site and not plan.runbook:
        key = ('rollback' if plan.mode == 'rollback' else 'deploy') + ('_source' if plan.source else '')
        if '{commit}' in settings[key]:
            plan.command = settings[key].replace('{commit}', version)
        else:
            no(f'sites.{plan.site}.{key} is a description, not a command with {{commit}}',
               'write the rollback command, with {commit}, in that key')
    if named := settings.get('worktree'):
        plan.folder, problems = worktree_problems(top, named, None, plan.site)
        plan.problems += problems
    else:
        plan.folder = top
        plan.problems += linked_checkout_problems(top)
    if plan.runbook and plan.folder:
        plan.problems += checkout_problems(plan.folder, version)
    plan.basis.append(f'{branch} deploys to {where} {settings["url"]} [branch_targets.{branch}]')
    return plan


def checkout_problems(folder, version):
    """Why this checkout is not exactly `version`: a runbook builds from what is checked out."""
    problems = []
    head = git(folder, 'rev-parse', 'HEAD')
    if head != version:
        problems.append(('condition', f'{folder} is at {str(head)[:12]}, not at the approved {version[:12]}',
                         f'check out {version[:12]} there'))
    if git(folder, 'status', '--porcelain', '--untracked-files=all') != '':
        problems.append(('condition', f'{folder} has uncommitted changes', 'commit or remove them there'))
    return problems


def hotfix_deploy_problems(top, gate, main, released, version, ledger):
    """ADR 0019's conditions on a hotfix that skips the preview, except the full suites, which every
    deploy of one checks."""
    short, problems = version[:12], []
    if version != released:
        problems.append(('condition', f'the hotfix {short} is not the tip of the remote `{main}`',
                         f'push it to `{main}` first'))
    names = git(top, 'for-each-ref', '--points-at', version, '--format=%(refname)', 'refs/heads', 'refs/remotes') or ''
    if not re.search(r'(?m)^refs/(?:heads|remotes/[^/\n]+)/hotfix/\d+-\S+$', names):
        problems.append(('condition', f'no branch `hotfix/<ticket>-<description>` is at {short}',
                         'deploy the commit of the hotfix branch'))
    if not (gate.release_approved(top, version, main, user_objection) and approved_as_hotfix(top, gate, version, main)):
        problems.append(('condition', f'the user has not approved {short} as a hotfix (急修)',
                         f'ask with --action \'push {main} {version}\' and push it with `preauth do`'))
    return problems + hotfix_review_problems(top, version, ledger)


def approved_as_hotfix(top, gate, version, main):
    """Whether a card behind the recorded release approval said this commit is a hotfix."""
    for line in gate.release_approvals_path(top).read_text(encoding='utf-8').splitlines():
        try:
            entry = json.loads(line)
            offer = read_offer(Path(entry['record']))
        except (ValueError, KeyError, TypeError):
            continue
        if entry.get('commit') == version and entry.get('branch') == main and offer and any(
                reason.startswith(f'release: hotfix (急修) {version[:12]}') for reason in offer['reasons']):
            return True
    return False


def readiness_problems(top, version, ledger):
    from lat_ledger import reviewed, ticket_ref, tiny_exempt

    def covers(row):
        return row_covers(row, version)

    rows = [r for r in (ledger or {}).get('items', []) if r['status'] != 'cancelled']
    impls = [r for r in rows if r['stage'] == 'impl' and r['status'] == 'done' and covers(r)]
    if not impls:
        return [('missing-record', f'Finish an impl row with independent final review and QA for {version}',
                 'close the impl row with this commit as evidence after its final review and QA')]
    problems = []
    for row in impls:
        ticket = ticket_ref(top, row['ticket'])
        related = [r for r in rows if ticket_ref(top, r['ticket']) == ticket]
        if not reviewed(ledger, row, version):
            problems.append(('missing-record', f"Row {row['id']} needs an independent final review of {version}",
                             'have an independent reviewer review this commit and record it with '
                             '`lat.py ledger review-result`'))
        qa = [r for r in related if r['stage'] == 'qa']
        if not tiny_exempt(ledger, row) and not any(
                r['status'] == 'done' and row_covers(r, version, require_attestation=True) for r in qa):
            problems.append(('missing-record', f"Finish QA for {row['ticket']} at {version}",
                             'run QA on this commit and close its QA row'))
        problems += open_findings(top, ledger, row)
    return problems


def controller_readiness(top, version, ledger, controller, session, branch):
    """readiness_problems, with the review and QA of the controller's own active round when the
    action's project has no done impl row for this version. Only rows whose full owner/repo#N a
    merged commit cites, on this exact commit, count; a ledger that cannot be read counts as
    no evidence."""
    own = readiness_problems(top, version, ledger)
    rows = [r for r in (ledger or {}).get('items', []) if r['status'] != 'cancelled']
    if not own or not controller or any(
            r['stage'] == 'impl' and r['status'] == 'done' and row_covers(r, version) for r in rows):
        return own
    try:
        from lat_ledger import ticket_ref
        folder = project_folder(controller)
        if shared_lat_dir(folder).resolve() == shared_lat_dir(top).resolve():
            return own
        theirs = round_ledger(folder, session)
        if not theirs:
            return own
        log = git(top, 'log', '--format=%B', version, *(['--not', f'refs/heads/{branch}'] if branch else []))
        log = log or git(top, 'log', '-1', '--format=%B', version) or ''
        tracker = own_tracker(top)
        cited = {((repo or tracker or '').lower(), number) for repo, number in ISSUE_REF.findall(log)}
        cited = {key for key in cited if key[0]}

        # A bare #N is a ticket of this project's tracker; one it does not name is never guessed.
        unnamed = set() if tracker else {number for repo, number in ISSUE_REF.findall(log) if not repo}

        def evidence(row, bare_number=False):
            match = re.fullmatch(r'([\w.-]+/[\w.-]+)#([1-9]\d*)', str(row.get('ticket')))
            commits = covered_commits(row, require_attestation=True)
            return (bool(match) and (match[2] in unnamed if bare_number else (match[1].lower(), match[2]) in cited)
                    and row['status'] == 'done'
                    and row['stage'] in ('impl', 'qa')
                    and any(sha and len(sha) >= SHORTEST_COMMIT and version.startswith(sha) for sha in commits)
                    and not (row.get('qa_counts') or {}).get('fail'))

        adopted = [dict(row, tiny=False) for row in theirs['items'] if evidence(row)]
        if not any(row['stage'] == 'impl' for row in adopted):
            if any(row['stage'] == 'impl' and evidence(row, True) for row in theirs['items']):
                kind, reason, *fix = own[0]
                reason += (f"; the controller's rows were not taken: these commits cite a bare #N and {top} "
                           f'names no issue tracker. Name it with a `gh issue ... -R owner/repo` command in '
                           f'{TRACKER_DOC}')
                return [(kind, reason, *fix), *own[1:]]
            return own
        tickets = {ticket_ref(folder, row['ticket']) for row in adopted}
        # Every row of those tickets counts for open findings, adopted as evidence or not.
        related = {r['id'] for r in theirs['items'] if r['status'] != 'cancelled'
                   and ticket_ref(folder, r['ticket']) in tickets}
        merged = dict(theirs, workspace=str(top), items=adopted,
                      reviews=theirs['reviews'], problems=theirs['problems'])
        problems = readiness_problems(top, version, merged)
        problems += [('condition', f"Resolve problem {p['id']} with ledger problem-update",
                      'fix the finding, then record it with `lat.py ledger problem-update`')
                     for p in theirs['problems']
                     if p['row'] in related and p['level'] in ('甲', '乙') and not p['resolution']]
        # What this project's own ledger holds against the ticket stays.
        for row in rows:
            if ticket_ref(top, row['ticket']) in tickets:
                problems += open_findings(top, ledger, row)
                if row['stage'] == 'qa' and row_covers(row, version) and (row.get('qa_counts') or {}).get('fail'):
                    problems.append(('condition', f"Finish QA for {row['ticket']} at {version}",
                                     'run QA on this commit and close its QA row'))
        # One line per reason; a gate outranks a missing record that reads the same.
        found = {}
        for problem in problems:
            if problem[1] not in found or problem[0] == 'condition':
                found[problem[1]] = problem
        return list(found.values())
    except Exception:  # noqa: BLE001 - another project's ledger that cannot be read is no evidence
        return own


def recorded_objections(top, version, branch, session, folders, without=None):
    """What any LAT ledger in `folders` holds against a merge of `version` into `branch`: open 甲 or 乙
    findings and failed QA on the tickets it carries. The readiness check stops at a missing impl row,
    so it may not show them. `without` (`git log` arguments) names what was there before, for a push
    or a deploy. Raises ValueError when the round's own ledger or the commits cannot be read."""
    target = f'refs/heads/{branch}'
    if without is None:
        without = ['--not', target] if git(top, 'rev-parse', '--verify', '--quiet', target) else []
    log = git(top, 'log', '--format=%B', version, *without)
    if log == '':  # the branch already has it
        log = git(top, 'log', '-1', '--format=%B', version)
    tips = git(top, 'for-each-ref', f'--points-at={version}', '--format=%(refname:short)', 'refs/heads')
    if log is None or tips is None:
        raise ValueError(f'cannot list the commits {version[:12]} brings')
    tips = set(tips.split()) - {branch}
    from lat_ledger import ticket_keys
    tracker = own_tracker(top) or ''
    tickets = {((repo or tracker).lower(), number) for repo, number in ISSUE_REF.findall(log)}
    rows, problems, seen = [], [], set()
    for folder in folders:
        lat = shared_lat_dir(folder).resolve()
        if lat in seen:
            continue
        seen.add(lat)
        round_ledger(folder, session)  # an unreadable one raises; repo_ledgers would skip it
        own = own_tracker(folder) or ''
        for name, ledger in repo_ledgers(folder):
            for row in ledger['items']:
                if row['status'] == 'cancelled':
                    continue
                keys = ticket_keys(row['ticket'], own)
                rows.append((f'{name} row {row["id"]}', row, keys))
                if row_covers(row, version) or row.get('branch') in tips:
                    tickets |= keys
                problems += [(f'{name} problem {p["id"]} ({p["level"]})', keys) for p in ledger['problems']
                             if p['row'] == row['id'] and p['level'] in ('甲', '乙') and not p['resolution']]

    def about(keys, ticket):  # a side that names no repo matches by number
        return any(number == ticket[1] and (repo == ticket[0] or not repo or not ticket[0])
                   for repo, number in keys)

    found = [f'{label} is unresolved' for label, keys in problems if any(about(keys, t) for t in tickets)]
    for ticket in sorted(tickets):
        done = [(row.get('done_at') or '', label, row) for label, row, keys in rows
                if row['stage'] == 'qa' and row['status'] == 'done' and about(keys, ticket)]
        if not done:
            continue
        _, label, row = max(reversed(done), key=lambda item: item[0])  # the latest QA replaces earlier ones
        if (row.get('qa_counts') or {}).get('fail') and not row.get('qa_waiver'):
            found.append(f'{label}: QA of {ticket_name(ticket)} ended with FAIL')
    return list(dict.fromkeys(found))


def rerun_only_merge_problems(top, version, ledger):
    """Each group of the newest pre-merge affected summary for the version that passed only on
    the automatic rerun, as a condition, unless a review recorded on the round ledger
    (`lat.py ledger review-result --rerun-ack`) acknowledges that group's record. A summary
    counts by the content it tested: one made with uncommitted changes names the commit but did
    not test it."""
    tree = git(top, 'rev-parse', f'{version}^{{tree}}')
    try:
        summaries = load_suite_gate().affected_summaries('pre-merge', tree)
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'pre-merge summary lookup failed: {error}')]
    if not summaries or summaries[-1].get('passed') is not True:
        return [('condition', f'Run affected --purpose pre-merge for {version}: missing or failed summary',
                 'run `suite-gate.py affected --purpose pre-merge` on this commit, with nothing '
                 'uncommitted, until it passes, then check again. 紀錄必須在預設狀態資料夾產生。')]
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
            'it on the round ledger with `lat.py ledger review-result --row <row> --reviewer '
            f'<name> --clean --rerun-ack {fingerprint[:12] or "<fingerprint>"}`, then check again'),
            'a reviewer looks at the first failures and records `--rerun-ack` as the reason says'))
    return problems


def tiny_merge_problems(top, version, ledger, orchestrator=None):
    """Conditions for each tiny-lane ticket of the round ledger that the merged version
    carries (a row's branch points at it, or a non-merge commit the integration branch lacks
    names the ticket): the tiny check's hard limits from the ticket card's base commit, an impl row the
    orchestrator owns, and the reviewer's four-limit confirmation, which must cover every hint
    the check shows now, on the same content. Cancelled rows count only for the base commit
    (tiny_base). Rows are grouped by ticket the way the ledger
    does (a bare number is the project's own tracker). Each refusal tells the orchestrator to
    return to the normal flow."""
    from lat_ledger import ticket_keys, tiny_base
    recorded = [item for item in (ledger or {}).get('items') or [] if isinstance(item, dict)]
    items = [item for item in recorded if item.get('status') != 'cancelled']
    own = own_tracker(top) or ''

    def keys(item):
        return ticket_keys(item.get('ticket', ''), own)
    tickets = list(dict.fromkeys(key for item in items if item.get('tiny') for key in keys(item)))
    if not tickets:
        return []
    import lat_preauth_size as size
    integration = ledger.get('integration_branch')
    # Merge commits left out: merging the integration branch in names tickets it brought along.
    messages = (git(top, 'log', '--no-merges', '--format=%B', version, '--not',
                    f'refs/heads/{integration}') if integration else None) or ''
    reviews = [review for review in ledger.get('reviews') or [] if isinstance(review, dict)]
    problems = []
    for key in tickets:
        rows = [item for item in items if key in keys(item)]
        if not (any(version.startswith(sha) for row in rows
                    for sha in row.get('evidence', {}).get('commit', []))
                or any(row.get('branch') and git(top, 'rev-parse', f'refs/heads/{row["branch"]}')
                    == version for row in rows)
                or re.search(rf'#{key[1]}\b', messages)):
            continue
        label = f'tiny-lane ticket {ticket_name(key)}'
        back = size.normal_flow(next(row.get('id') for row in rows if row.get('tiny')))
        impl = next((row for row in rows if row.get('stage') == 'impl'), None)
        try:
            if not impl or not impl.get('base_commit'):
                raise ValueError('no impl row with a base commit')
            base = tiny_base(top, [item for item in recorded if key in keys(item)])
            check = size.tiny_check(top, base, version, integration)
        except ValueError as error:
            problems.append(('condition', f'{label}: the tiny check cannot run ({error}); '
                                          f'{back}', TINY_FIX))
            continue
        refused = check['problems'] + size.orchestrator_problems(
            rows, ledger.get('orchestrator'), orchestrator)
        problems += [('condition', f'{label}: {reason}; {back}', TINY_FIX)
                     for reason in refused]
        if refused:
            continue
        ids = {row.get('id') for row in rows}
        confirmed = [review['tiny'] for review in reviews
                     if review.get('row') in ids and isinstance(review.get('tiny'), dict)]
        shown = ('; hints the confirmation must address: ' + '; '.join(check['hints'])
                 if check['hints'] else '')
        record = (f'`lat.py ledger review-result --row {impl.get("id")} --reviewer <name> '
                  '--clean --tiny-confirm' + (' --tiny-hints "<how each hint was checked>"'
                                              if check['hints'] else '') + '`')
        if not confirmed:
            problems.append(('condition', (
                f'{label} has no reviewer confirmation of the four limits (one ticket, at most '
                f'{size.TINY_CODE_LINES} added code lines, no new feature, no data or storage '
                f'format change){shown}. The reviewer confirms with {record}; otherwise '
                f'{back}'), TINY_FIX))
            continue
        if confirmed[-1].get('content') != check['content']:
            problems.append(('condition', (
                f'{label}: the change differs from what the reviewer confirmed (content '
                f'{str(confirmed[-1].get("content"))[:12]} at commit '
                f'{str(confirmed[-1].get("commit"))[:12]}, now {check["content"][:12]} at '
                f'{version[:12]}){shown}. The reviewer looks at the new change and confirms '
                f'again with {record}; otherwise {back}'), TINY_FIX))
            continue
        missing = [hint for hint in check['hints'] if hint not in confirmed[-1].get('hints', [])]
        if missing:
            problems.append(('condition', (
                f'{label}: the reviewer confirmation does not cover these hints: '
                f'{"; ".join(missing)}. The reviewer confirms again with {record}; otherwise '
                f'{back}'), TINY_FIX))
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


def skill_install_problems(top, layers, gate, version):
    """A release from the production source installs the skills too, so it needs that permission."""
    install = action_settings(layers, 'install-host').get('allow')
    try:
        if not gate.skill_folders(top, version):
            return []
    except (OSError, RuntimeError, ValueError) as error:
        return [('error', f'cannot list the skills of {version[:12]}: {error}')]
    if install is None:
        return [('unset', 'no layer sets actions.install-host.allow')]
    return [] if install[0] else [
        ('allow-false', f'actions.install-host.allow=false from {origin(install[1], install[2])}')]


def evaluate(action, *, branch=None, commit=None, workspace=None, session=None, attempt=False,
             cannot_fix=None, controller=None, standing=None, site=None, mode=None):
    """The check's verdict as a dict: verdict (allow, fix, escalate or ask), action, target,
    basis lines, reasons, reason_kinds giving each reason's kind (REASON_KINDS) and
    reason_fixes giving each reason's agent fix or None when it needs the user, both in the
    same order. `attempt` (check and do) counts a send-back; other callers only read it.
    `controller` is the controller's own folder when the action is in another project.
    `standing` tries the check with that standing yes (lat_preauth_always) in place.
    For deploy, `site` is the one a card names and `mode` normal, rollback or hotfix (deploy_plan)."""
    workspace = Path(workspace or Path.cwd())
    session = session or next((os.environ[key] for key in SESSION_ENVS if os.environ.get(key)),
                              None)
    branch = short_branch(branch) if branch else branch
    target = ' '.join(part for part in (branch, commit) if part)
    result = dict(verdict='ask', action=action, target=target, basis=[], reasons=[],
                  reason_kinds=[], reason_fixes=[])
    fixes = []

    def ask(kind, *reasons, fix=None):
        result['reasons'] += reasons
        result['reason_kinds'] += [kind] * len(reasons)
        result['reason_fixes'] += [fix] * len(reasons)

    def ask_each(problems):
        for kind, reason, *fix in problems:
            ask(kind, reason, fix=fix[0] if fix else None)

    if action in ALWAYS_ASK:
        ask('always-ask', f'always ask: {ALWAYS_ASK[action]}; no setting can pre-authorize it')
        return result
    if action not in ACTIONS and action != DEPLOY:
        ask('error', f'unknown action `{action}`; known: {", ".join(ACTIONS)}',
            fix='check again with one of the known actions')
        result['verdict'] = 'fix'
        return result
    layers, problems, top, _ = load_layers(workspace)
    if warnings := residual_warnings(layers):
        result['warnings'] = warnings
    if why := superseded_refusal(layers, action):
        ask('error', why, fix='check again with the action it names')
        result['verdict'] = 'fix'
        return result
    if problems:
        ask('error', *problems)
        return result
    if top is None and action in NEEDS_GIT:
        # Branches, commits, suite records and the main checkout are all Git; without it no
        # condition can hold, whatever a layer allows.
        ask('always-ask', f'{workspace} is not in a Git repository; {action} is checked '
                          'against Git (branch, commits, main checkout), so it always asks here')
        return result
    ledger = round_ledger(top, session)
    if action in (*NEEDS_GIT, DEPLOY) and (conflict := integration_conflict(ledger, layers)):
        ask('condition', conflict, fix=CONFLICT_FIX)
        result['verdict'] = 'fix'
        return result
    effective, label, switch = action_settings(layers, action), f'actions.{action}', 'allow'
    plan = history = None
    if branch_targets(layers) is not None and action in SWITCHES:
        effective, label, switch = branch_settings(layers, action, branch), f'branch_targets.{branch}', SWITCHES[action]
    if action == DEPLOY:
        plan = deploy_plan(top, layers, ledger, branch, commit, mode)
        if site and plan.site and site != plan.site:
            plan.problems.append(('condition', f'the card names site `{site}`, but `{branch}` now deploys to '
                                               f'`{plan.site}`', f'ask again about `{plan.site}`'))
        site = plan.site
        result['target'] = target = ' '.join(filter(None, (branch, site, plan.version or commit)))
        history = plan.history
    allow = effective.get('allow')
    from lat_preauth_always import covers, describe as standing_words, in_force
    if standing is None and (standing := in_force(layers, action, branch, site)):
        asked = commit or (f'refs/heads/{branch}' if action == 'push' and branch else 'HEAD')
        if user_objection(shared_lat_dir(controller or top) / 'decisions', top, action, branch, asked, site):
            standing = None  # The user was asked about this very work and has not said yes.
    covered = set()  # the reasons the standing yes may let through, once the rest is known

    def permission(kind, reason, layer=None):
        """A reason about this action's own allow or branches; only here, as install-host's share the kinds."""
        if standing and covers(standing, kind, layer):
            covered.add(reason)
        ask(kind, reason)

    if allow is None:
        permission('unset', f'no layer sets {label}.allow')
    elif allow[0] is False:
        permission('allow-false', f'{label}.{switch}=false from {origin(allow[1], allow[2])}', allow[1])
    else:
        result['basis'].append(describe(switch, *allow, label))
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
            ask('error', '--branch is required for this action',
                fix='check again with --branch <branch>')
        elif branches is None:
            permission('unset', f'no layer sets {label}.branches')
        elif branch not in map(short_branch, branches[0]):
            permission('branch-list', f'branch `{branch}` is not in {label}.branches '
                                      f'{json.dumps(branches[0])} from {origin(branches[1], branches[2])}')
        else:
            result['basis'].append(describe('branches', *branches, label))
    integration = None
    if action in (*NEEDS_GIT, DEPLOY):
        integration = integration_branch(ledger, layers)
        ledger = with_branch(ledger, layers)
    version = None
    source, rollback_source = None, False
    if action in SOURCE_ACTIONS:
        try:
            source = release_source(top)
            if source:
                gate, flow, remote = source
                main = flow['production']
                ships, home = release_branch(layers, main)
                if ships is None:
                    raise ValueError(NO_RELEASE_BRANCH)
                released = exact_remote_tip(top, remote, ships)
                main_tip = released if ships == main else exact_remote_tip(top, remote, main)
        except (OSError, RuntimeError, ValueError) as error:
            ask('error', f'release source check failed: {error}')
            return result
    if plan:
        version = plan.version
        ask_each(plan.problems + plan.asks)
        result['basis'] += plan.basis
        result['deploy'] = dict(site=plan.site, url=plan.settings.get('url'), mode=plan.mode, runbook=plan.runbook,
                                command=plan.command)
        if plan.production and version:
            ask_each(held_problems(top, lambda held: contains_strictly(top, held, version)))
            if plan.mode != 'rollback':
                # Every ticket this brings to the site; when that cannot be told, the whole history.
                without = brought_by(top, version, action, branch, history)[0] or []
                ask_each(failure_problems(top, version, branch, session, controller, without))
        if plan.source and version:
            ask_each(skill_install_problems(top, layers, load_suite_gate(), version))
    elif source:
        version = resolve_version(top, commit or released or 'HEAD')
        if version is None:
            ask('error', f'cannot resolve the version to release (`{commit or released}`)',
                fix=f'`git fetch {remote}`, or give a --commit that exists')
        else:
            if (ships != main and version == main_tip and released and resolve_version(top, released)
                    and not is_ancestor(top, version, released)):
                # On the production branch and not in the release branch yet: only an approved hotfix.
                problems = (hotfix_deploy_problems(top, gate, main, main_tip, version, ledger)
                            + gate_problems(top, version, True))
            else:
                problems = source_problems(top, action, version, released, ships,
                                           site_history(layers, home) if home else deploy_target(effective))
                if ships != main and version == released:
                    problems += lacks_main_problems(top, flow, remote, ships, main_tip, version)
            rollback_source = any(problem[0] == 'rollback' for problem in problems)
            ask_each(linked_checkout_problems(top) + problems)
            result['basis'].append(f'release source is the remote `{ships}` '
                                   '(release_flow.production_source)')
            if action == 'deploy-prod':
                ask_each(held_problems(top, lambda held: contains_strictly(top, held, version)))
                ask_each(skill_install_problems(top, layers, gate, version))
    elif action == 'deploy-preview':
        version = resolve_version(top, commit or 'HEAD')
        if version is None:
            ask('error', f'cannot resolve the version to deploy (`{commit}`)', fix='give a --commit that exists')
        else:
            ask_each(preview_deploy_problems(top, version))
            ask_each(held_problems(top, lambda held: contains_strictly(top, held, version)))
    elif action in MAIN_CHECKOUT_ACTIONS:
        found = integration
        named = action == 'deploy-test' and effective.get('worktree')
        if named:
            # Every later check reads the tree that deploys; records stay in the main checkout.
            folder, problems = worktree_problems(top, named[0], found and found[0])
            ask_each(problems)
            top = folder or top
            if folder:
                result['basis'].append(describe('worktree', *named, label))
        else:
            redeploy = action == 'deploy-prod' and deployed_to_production(
                top, git(top, 'rev-parse', 'HEAD'), deploy_target(effective))
            ask_each(main_checkout_problems(top, found and found[0], redeploy))
        if found:
            result['basis'].append(f'integration branch `{found[0]}` from {found[1]}')
        version = None if named and not folder else resolve_version(top, 'HEAD')
        if version and commit and resolve_version(top, commit) != version:
            ask('condition', f'commit `{commit}` is not HEAD',
                fix=f'check out that commit in {top if named else "the main checkout"}, or give HEAD')
        if action == 'install-host' and version:
            ask_each(install_hotfix_problems(top, layers, version))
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
            ask('error', f'cannot resolve the version to push (`{commit or branch}`)',
                fix='give a --commit or --branch that exists in this repository')
        else:
            problems, found = unpushed_commit_problems(top, version, ledger, branch)
            listed = (allow and allow[0] is True and branches
                      and branch in map(short_branch, branches[0]) and not releases(top, branch, version))
            if (listed and problems and all(kind in ('condition', 'no-ticket') for kind, *_ in problems)
                    and not user_objection(shared_lat_dir(controller or top) / 'decisions', top, action,
                                           branch, version)):
                # The user already allowed this push: these commits are a note, not a question (#1070).
                # One they were asked about and did not say yes to stays theirs.
                result['notes'] = [reason for _, reason, *_ in problems]
                result['basis'] += [f'noted, not asked: {reason}' for reason in result['notes']]
            else:
                ask_each(problems)
            try:
                ask_each(held_problems(top, unpushed(top, version)))
            except ValueError as error:
                ask('error', str(error))
            ask_each(release_flow_problems(top, version, branch, ledger))
            if not problems:
                result['basis'].append(
                    f'every unpushed commit of {version[:12]} references a ticket on a LAT '
                    'ledger of this repo' + ''.join(
                        f'; {", ".join(f"#{n}" for n in sorted(tickets))} on {name}'
                        for name, tickets in sorted(found.items())))
    if ledger and (action == 'deploy-prod' or plan and plan.production or action == 'push' and branch == 'main'):
        from lat_ledger import qa_gap_text, qa_gaps, ticket_ref
        # Production and release only, and only tickets whose commits are in what ships. A FAIL asks
        # the user, with no fix line. UNPROVEN alone is listed in the basis, which the action record
        # and the delivery report carry: asking on it would ask at nearly every release (retro B02).
        since = [f"--since={ledger['created_at']}"] if ledger.get('created_at') else []
        log = git(top, 'log', '--format=%B', *since, commit or (version if source else None) or 'HEAD')
        shipped = None if log is None else {number for _, number in ISSUE_REF.findall(log)}
        rows = [row for row in qa_gaps(ledger)
                if shipped is None or ticket_ref(ledger['workspace'], row['ticket'])[1] in shipped]
        ask('condition', *(f"{qa_gap_text(row)}; fix and prove it in a new QA row, or ask the user and record "
                           f"the answer with `lat.py ledger qa-waive {row['id']} --decision '<ID> r<N>'` "
                           '(one question may cover several rows if it names each ticket)'
                           for row in rows if row['qa_counts']['fail']))
        result['basis'] += [f'ships with {qa_gap_text(row)}' for row in rows if not row['qa_counts']['fail']]
    merged = resolve_version(top, commit) if action == 'merge' and commit else None
    if action == 'merge' and not merged:
        ask('condition', 'Give --commit with a resolvable version to merge',
            fix='check again with --commit <sha> of the version to merge')
    if merged:
        ask_each(controller_readiness(top, merged, ledger, controller, session, integration and integration[0]))
        if branch and 'missing-record' in result['reason_kinds']:
            # The user must see these before a yes, and no standing yes covers them (#1071).
            ask_each(failure_problems(top, merged, branch, session, controller))
        ask_each(rerun_only_merge_problems(top, merged, ledger))
        ask_each(tiny_merge_problems(top, merged, ledger, session_name(top, session)))
    if rollback_source or plan and plan.mode == 'rollback':
        result['basis'].append(f'{str(version)[:12]} was released before; its suites are not asked again')
    elif plan:
        if version and plan.site:
            ask_each(deploy_suite_problems(top, version, plan, branch_targets(layers)[branch], result['basis'], fixes))
    elif action == 'install-host' and version:
        problems, folders = install_gate_problems(top, version)
        ask_each(problems)
        if not problems and folders:
            result['basis'].append(f'every full suite in the {len(folders)} skill folders '
                                   f'passed for {version[:12]}')
        elif not problems:
            result['basis'].append(f'every registered full suite passed for {version[:12]}')
    elif action in GATE_ACTIONS and version and (action != 'push' or branch == 'main'
                                                 or gated_branch(top, version, branch)):
        # From the production branch the preview's full-suite records are reused; the
        # affected-only route ends with the switch.
        rollback = effective.get('rollback') if action in DEPLOY_ACTIONS and not source else None
        affected = None
        if rollback and rollback[0].strip():  # blank text states no method
            affected, basis = affected_deploy_problems(top, version, action,
                                                       deploy_target(effective))
            if not affected:
                result['basis'] += [describe('rollback', *rollback, label),
                                    'no full suite needed: ' + basis]
        if affected is None or affected:
            problems = gate_problems(top, version, bool(source)
                                     or action == 'push' and gated_branch(top, version, branch))
            if problems and affected:
                ask_each(('condition', 'rollback is set, but the post-merge affected tests do '
                                       f'not cover this deploy: {reason}; a full suite is '
                                       'required', FULL_SUITE_FIX) for reason in affected)
                fixes.append(affected_run_step(top, version, action, deploy_target(effective)))
            elif problems and action in DEPLOY_ACTIONS and not source:
                ask('condition', f'no rollback method is set for {action}; a full suite is '
                                 'required', fix=FULL_SUITE_FIX)
                fixes += ['to deploy without a full suite, first set `rollback = "<how to roll '
                          f'back>"` under [actions.{action}] in the project layer '
                          f'{layers[0].location} (the global layer\'s `rollback` does not '
                          'count)', affected_run_step(top, version, action,
                                                      deploy_target(effective))]
            ask_each(problems)
            if not problems:
                result['basis'].append(f'every registered full suite passed for {version[:12]}')
    if standing:
        covered |= {reason for reason, kind in zip(result['reasons'], result['reason_kinds'])
                    if kind in ('missing-record', 'no-ticket') and covers(standing, kind)}
    if covered and (shipped := merged or version):
        # It lets nothing through, and the ordinary reasons stay, when what the action ships cannot be
        # told or holds a recorded failure or a held commit; those are then listed for the user too.
        def listed():
            return ('recorded-failure' in result['reason_kinds']
                    or any(reason.startswith('held commits') for reason in result['reasons']))
        without, stop = brought_by(top, shipped, action, branch, history or deploy_target(effective))
        if not stop and not listed():
            new = set((git(top, 'rev-list', shipped, *without) or '').split())
            stop = [*failure_problems(top, shipped, branch, session, controller, without),
                    *held_problems(top, new.__contains__)]
            ask_each(stop)
        if stop or listed():
            covered = set()
    if covered:
        passed = [reason for reason in result['reasons'] if reason in covered]
        noted = [reason for reason, kind in zip(result['reasons'], result['reason_kinds'])
                 if reason in covered and kind in ('missing-record', 'no-ticket')]
        keep = [reason not in covered for reason in result['reasons']]
        for key in ('reasons', 'reason_kinds', 'reason_fixes'):
            result[key] = [value for value, kept in zip(result[key], keep) if kept]
        if noted:
            result['notes'] = [*result.get('notes', []), *noted]
        result['basis'] = [standing_words(action, standing), *result['basis'],
                           *(f'let through by {standing["source"]}: {reason}' for reason in passed)]
    if fixes:
        result['fixes'] = fixes
    if action in DEPLOY_ACTIONS and version:
        note = deploy_base_note(top, version, action, deploy_target(effective))
        if note:
            result['deploy_base'] = note
    if plan and version and plan.site:
        if note := deploy_base_note(top, version, action, history):
            result['deploy_base'] = note
        if plan.runbook:
            paths, why = changed_paths(top, version, action, history)
            result['runbook'] = dict(path=plan.settings['runbook'], changed_paths=paths,
                                     **(dict(changed_paths_unknown=why) if why else {}))
    runbook = effective.get('runbook') if action in DEPLOY_ACTIONS else None
    if runbook and runbook[0].strip():  # blank text names no doc
        paths, why = changed_paths(top, version, action, deploy_target(effective))
        result['runbook'] = dict(path=runbook[0], changed_paths=paths)
        if why:
            result['runbook']['changed_paths_unknown'] = why
    if not result['reasons']:
        result['verdict'] = 'allow'
    elif all(result['reason_fixes']):
        result['verdict'] = 'fix'
    if records_only(result, top, branch, merged):
        result['settle'] = ('Only records are missing. If the review and the tests were really done, two advisors '
                            'may settle it: run `ask` with '
                            f"--action 'merge {branch} {merged}' and state on the card what was done")
    if result['verdict'] != 'ask' or any(result['reason_fixes']):
        # The version asked about: an explicit --commit, else what the check resolved (HEAD).
        asked = (resolve_version(top, commit) or commit) if commit else None
        key = ' '.join(filter(None, (action, branch, asked or merged or version)))
        route(result, top, session, key, attempt, cannot_fix)
    return result


def failure_problems(top, version, branch, session, controller, without=None):
    """recorded_objections as reasons of the check."""
    folders = [top, *([project_folder(controller)] if controller else [])]
    try:
        found = recorded_objections(top, version, branch, session, folders, without)
    except (OSError, ValueError) as error:
        return [('error', f'cannot read what the ledgers hold against {version[:12]}: {error}')]
    return [('recorded-failure', failure, 'fix it and record the result on that ledger') for failure in found]


def brought_by(top, version, action, branch, target):
    """(`git log` arguments leaving out what the action's own target already has, None), or (None, why it
    cannot be told). A commit elsewhere, on another remote branch say, is still new to this target.
    A target branch that is not known yet has nothing, so the whole history counts."""
    if action in (*DEPLOY_ACTIONS, DEPLOY):
        base, _, why = last_deploy_base(top, version, action, target)
        return (['--not', base['commit']], None) if base else (None, why)
    if action == 'merge':
        there = f'refs/heads/{branch}'
    else:
        try:
            there = f'refs/remotes/{load_suite_gate().default_remote(Path(top))}/{branch}'
        except (OSError, RuntimeError, ValueError) as error:
            return None, str(error)
    return (['--not', there] if git(top, 'rev-parse', '--verify', '--quiet', there) else []), None


def records_only(result, top, branch, commit, user=False):
    """Whether a merge is stopped by missing records and by nothing the advisors may not answer for.
    `user`: the user may also answer for the recorded failures their card listed."""
    kinds = set(result['reason_kinds'])
    return (result['action'] == 'merge' and 'missing-record' in kinds
            and kinds <= {*ADVISOR_KINDS, *(['recorded-failure'] if user else [])}
            and bool(branch) and not releases(top, branch, commit))


def card_may_waive(result, top, branch, commit):
    """Whether a card listing every reason may be asked, and its yes run, before escalation."""
    return (all(kind == 'missing-record' for kind, fix in zip(result['reason_kinds'], result['reason_fixes']) if fix)
            or records_only(result, top, branch, commit, user=True))


def send_back_path(top, session):
    return shared_lat_dir(top) / 'v2/preauth-send-backs' / f'{session}.json'


def route(result, top, session, key, attempt, cannot_fix=None):
    """Send-backs of one action, branch and version in this session: an attempt with a reason
    the agent can fix adds one, an allow clears them. Past SEND_BACK_LIMIT, or when the count
    cannot be read or kept, the result is escalated: `fix` becomes `escalate`, a mixed ask
    shows every reason, and `escalated_at` dates it (an answer after it may waive the fixes)."""
    if top is None or not session or not DECISION_ID.fullmatch(session):
        return
    path = send_back_path(top, session)
    if not path.exists() and (result['verdict'] == 'allow' or not attempt):
        return
    try:
        if attempt:
            with locked(path.with_name(path.name + '.lock')):
                entry = bump(path, key, result['verdict'] != 'allow', cannot_fix)
        else:
            entry = read_counts(path).get(key) or dict(count=0)
    except (OSError, ValueError) as error:
        entry, why = None, f'the send-back count cannot be read or kept ({error})'
    else:
        why = f'sent back {entry["count"]} times for {key}'
        if entry.get('cannot_fix'):
            result['cannot_fix'] = entry['cannot_fix']
            why = f'the orchestrator declared that no agent can fix {key} ({entry["cannot_fix"]})'
    if result['verdict'] == 'allow' or (entry and entry['count'] <= SEND_BACK_LIMIT):
        return
    result['escalated'] = why + ('; the orchestrator decides: get it fixed, or ask the user, '
                                 'whose answer after this may waive the agent fixes')
    result['escalated_at'] = entry and entry.get('escalated_at')
    if result['verdict'] == 'fix':
        result['verdict'] = 'escalate'


def read_counts(path):
    original = _current_bytes(path)
    counts = {} if original is None else json.loads(original)  # an empty file is unreadable
    if not isinstance(counts, dict) or not all(
            isinstance(entry, dict) and type(entry.get('count')) is int and entry['count'] > 0
            and isinstance(entry.get('escalated_at'), (str, type(None)))
            for entry in counts.values()):
        raise ValueError(f'{path} is not a map of send-back counts')
    return counts


def bump(path, key, add, cannot_fix=None):
    """Add one send-back for `key` (dating the escalation), or clear it; the caller holds the
    lock. `cannot_fix`, the orchestrator's reason why no agent can settle it, escalates at
    once and stays in the entry. Returns the entry."""
    original = _current_bytes(path)
    counts = read_counts(path)
    entry = dict(count=0, escalated_at=None)
    if add:
        entry = counts[key] = dict(counts.get(key) or entry)
        entry['count'] += 1
        if cannot_fix:
            entry.update(count=max(entry['count'], SEND_BACK_LIMIT + 1), cannot_fix=cannot_fix)
        if entry['count'] > SEND_BACK_LIMIT and not entry.get('escalated_at'):
            entry['escalated_at'] = current_time().isoformat()
    else:
        counts.pop(key, None)
    text = json.dumps(counts, indent=1)
    if text.encode() != (original or b'{}'):
        write_text_atomic(path, text, expected=original)
    return entry


def verdict_line(result):
    head = f'{result["verdict"]} {result["action"]}' + (
        f' {result["target"]}' if result['target'] else '')
    if result['verdict'] == 'allow':
        return f'{head} — basis: ' + '; '.join(result['basis'])
    if result['verdict'] == 'fix':
        return (f'{head} — send back to the agent, do not ask the user: '
                + '; '.join(result['reasons']))
    if result['verdict'] == 'escalate':
        return f'{head} — {result["escalated"]}: ' + '; '.join(result['reasons'])
    # A mixed ask shows the user only the reasons that need them.
    shown = [reason for reason, fix in zip(result['reasons'], result['reason_fixes'])
             if fix is None or result.get('escalated')]
    return f'{head} — reasons: ' + '; '.join(shown or result['reasons']) + (
        f' ({result["escalated"]})' if result.get('escalated') else '')


def check_lines(result):
    """The text check prints after the verdict line: the deploy's runbook with what changed
    since the last deploy, then how to get past each ask that has a known fix."""
    lines = [f'Warning: {warning}' for warning in result.get('warnings', [])]
    base = result.get('deploy_base')
    if base:
        lines.append(f'Deploy base: the last full {result["action"]} {str(base["commit"])[:12]} '
                     f'({base["at"]}); skipped {base["skipped_partial"]} partial deploy(s) '
                     'after it')
    runbook = result.get('runbook')
    if runbook:
        lines.append(f'Read first: {runbook["path"]}')
        if runbook['changed_paths'] is None:
            lines.append('Changed top-level paths: cannot list them: '
                         + runbook['changed_paths_unknown'])
        else:
            lines.append(f'Changed top-level paths since the last successful '
                         f'{result["action"]}: ' + (', '.join(runbook['changed_paths']) or 'none'))
    lines += [f'Fix: {fix}' for fix in result.get('fixes', [])]
    pairs = list(zip(result['reasons'], result['reason_fixes']))
    if result['verdict'] in ('fix', 'escalate'):
        lines += [f'Fix: {reason} → {fix}' for reason, fix in pairs]
    else:
        lines += [f'Agent fix first (not for the user): {reason} → {fix}'
                  for reason, fix in pairs if fix]
    if result.get('settle'):
        lines.append(result['settle'])
    return lines


def other_controllers(workspace, session, action_repo=None):
    """This controller's session record, or None, and those of the other active ones, one per session."""
    own = next((r for r in session_records(workspace, session)
                if r.get('status') == 'active' and r.get('agent')), None) if session else None
    others = {}
    for top in filter(None, (workspace, action_repo)):
        for record in session_records(top):
            key = record['client'], record.get('session_id')
            if (record.get('status') == 'active' and record.get('agent')
                    and not (own and key == (own['client'], own['session_id']))):
                others[key] = record
    return own, list(others.values())


def named_controllers(names, own, agents):
    """(records, names nobody answers to) for `--to`: a controller is meant by its recorded or its
    current name. Any other agent that has the name now is not one."""
    import lat_watch
    found, missing = {}, []
    peers = [r for r in session_records(None) if r.get('status') == 'active' and r.get('agent')
             and (r['client'], r['session_id']) != (own['client'], own['session_id'])]
    for name in dict.fromkeys(names):
        meant = [r for r in peers if name == r['agent'] or name in lat_watch.aliases(agents, live_name(agents, r))]
        if not any(live_name(agents, r) for r in meant):
            missing.append(name)
        found.update({(r['client'], r['session_id']): r for r in meant})
    return list(found.values()), missing


def live_name(agents, record):
    """The name HCOM has now for the running session of this record, or None."""
    import lat_watch
    try:
        return lat_watch.reachable(record['client'], record['session_id'], record['agent'], agents)
    except ValueError:
        return None


def notice_agents():
    import lat_watch
    try:
        return lat_watch.entries(run_cli(['hcom', 'list', '--json'], timeout=30))
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise Refused(f'HCOM could not be read, so no recipient is known to be live: {error!s}')


def no_recipient_path(top, session, round_number):
    return shared_lat_dir(top) / 'v2/preauth-records' / f'{session}-r{round_number}-no-recipient.jsonl'


def note_no_recipient(top, session, round_number, own, wanted, gone):
    """Log that `own` found no other live controller to notify and return the `none-<n>` id
    that `record` accepts in place of an HCOM event id."""
    path = no_recipient_path(top, session, round_number)
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    old = (original or b'').decode('utf-8')
    identifier = f'none-{len(old.splitlines()) + 1}'
    entry = dict(id=identifier, sender=own, recorded=wanted, not_live=gone,
                 at=datetime.now(timezone.utc).isoformat())
    write_text_atomic(path, old + json.dumps(entry, ensure_ascii=False) + '\n', expected=original)
    detail = f' (recorded but not live: {", ".join(gone)})' if gone else ''
    print(f'lat-preauth: no other live controller to notify{detail}; nothing sent',
          file=sys.stderr)
    return identifier


def notify(args, text):
    own, others = other_controllers(controller_workspace(args), session_of(args),
                                    action_repo(args))
    if not own:
        raise Refused('this controller has no HCOM name in its session record, so the sender '
                      "is unknown; if the session is in another repo, give it as "
                      '--controller-workspace')
    import lat_watch
    agents = notice_agents()
    try:
        name = lat_watch.address(own['client'], own['session_id'], own['agent'], agents)
    except ValueError as error:
        raise Refused(f'the sender is unknown: {error}')
    sender = agents[name].get('base_name') or name  # what HCOM records as the sender
    if args.to:
        others, missing = named_controllers(args.to, own, agents)
        if missing:  # named on purpose, so no partial send
            raise Refused(f'no active LAT controller, or not live on HCOM: {", ".join(missing)}')
    wanted = list(dict.fromkeys(record['agent'] for record in others))
    gone = list(dict.fromkeys(record['agent'] for record in others if not live_name(agents, record)))
    targets = list(dict.fromkeys(filter(None, (live_name(agents, record) for record in others))))
    if not targets:  # no other live controller: nobody to tell, so say so on the record
        top, session = round_owner(args)
        with locked(session_lock(top, session)):
            _, round_number = current_round(top, session)
            return note_no_recipient(top, session, round_number, name, wanted, gone)
    if gone:  # recorded controllers HCOM no longer has
        print(f'lat-preauth: not sent to {", ".join(gone)}: not live on HCOM', file=sys.stderr)
    started = datetime.now(timezone.utc)
    run_cli(['hcom', 'send', *(f'@{target}' for target in targets), '--intent', 'inform',
             '--name', name, '--', text], timeout=60, failure='hcom send failed')
    found = run_cli(['hcom', 'events', '--type', 'message', '--from', sender, '--full',
                     '--after', started.isoformat(), '--last', '200'], timeout=30)
    ids = []
    for line in found.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        data = event.get('data') if isinstance(event, dict) else None
        moment = parse_time(str(event.get('ts', ''))) if isinstance(event, dict) else None
        if (isinstance(data, dict) and moment and moment >= started
                and event.get('type') == 'message' and isinstance(event.get('id'), int)
                and data.get('from') == sender and data.get('scope') == 'mentions'
                and data.get('mentions') and data.get('delivered_to')
                and data.get('text') == text):
            ids.append(event['id'])
    if not ids:
        raise Refused('hcom send returned but the message was not found in hcom events; it may '
                      'not have been delivered')
    if len(ids) > 1:
        raise Refused(f'the same text was sent more than once since the send began '
                      f'({", ".join(map(str, ids))}); cannot tell which one is this notice')
    return ids[0]

def asked_mode(args):
    """The deploy_plan mode the flags of check and do ask for; None for the other actions."""
    flags = [f'--{name}' for name in ('rollback', 'hotfix', 'full') if getattr(args, name)]
    if args.action != DEPLOY:
        if flags:
            raise Refused(f'{", ".join(flags)}: only for --action {DEPLOY}')
        return None
    if args.partial and args.full:
        raise Refused('give one of --partial and --full')
    return 'rollback' if args.rollback else 'hotfix' if args.hotfix else 'normal'


def scope_refusal(runbook, site, args):
    """Why --partial and --full do not fit this site, or None."""
    if not site:
        return None  # The check says what is wrong with the branch.
    if runbook and not (args.partial or args.full):
        return (f'site `{site}` deploys by its runbook: say --partial (some services were updated) or --full '
                '(the whole maintenance deploy)')
    if not runbook and (args.partial or args.full):
        return f'site `{site}` deploys by its configured command, always in full; drop --partial and --full'
    return None


def cmd_check(args):
    result = evaluate(args.action, branch=args.branch, commit=args.commit,
                      workspace=args.workspace, session=args.session_id, attempt=True,
                      cannot_fix=(args.cannot_fix or '').strip() or None,
                      controller=args.controller_workspace, mode=asked_mode(args))
    if scope := 'deploy' in result and scope_refusal(result['deploy']['runbook'], result['deploy']['site'], args):
        raise Refused(scope)
    if result['verdict'] == 'allow' and args.action in MAIN_CHECKOUT_ACTIONS:
        result['next_steps'] = 'Use lat.py preauth do to notify, execute and record.'
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(verdict_line(result))
        for line in check_lines(result):
            print(line)
        if 'next_steps' in result:
            print('Next steps: ' + result['next_steps'])
        if args.cannot_fix and result['verdict'] != 'allow' and args.action not in (*ALWAYS_ASK, 'install-host'):
            line = (f'{DEPLOY} {result["target"]}' if args.action == DEPLOY
                    else ' '.join(filter(None, (args.action, args.branch, args.commit))))
            print('Then ask the user with ' + ask_again(line, workspace=args.workspace,
                                                        sid=session_of(args)))
    return 0 if result['verdict'] == 'allow' else 1


def cmd_show(args):
    import lat_preauth_always as standing
    layers, problems, top, root = load_layers(Path(args.workspace or Path.cwd()))
    lines = ['Layers (narrowest first):']
    for layer in layers:
        state = 'in effect' if layer.present else f'not in effect: {layer.note}'
        lines.append(f'  {layer.name}: {layer.location} ({state})')
    if root and top is None:
        lines.append(f'Not in a Git repository: {", ".join(NEEDS_GIT)} always ask here.')
    if problems:
        lines.append('Problems (every check asks until fixed):')
        lines += [f'  - {problem}' for problem in problems]
    lines.append('Effective settings:')
    if conflict := integration_conflict(None, layers):
        lines.append(f'  integration_branch: {conflict}. Merge, push and deploy are refused until fixed: '
                     f'{CONFLICT_FIX}')
    else:
        found = integration_branch(None, layers)
        lines.append('  integration_branch = ' + (
            f'{json.dumps(found[0])}  ← {found[1]} (a round ledger naming another one is refused)'
            if found else '(not set; only the round ledger can name it)'))
    targets = branch_targets(layers)
    if targets is not None:
        lines += [f'  Warning: {warning}' for warning in residual_warnings(layers)]
        lines.append(f'  [branch_targets] replaces {", ".join(SUPERSEDED)} from every layer:')
        for branch, row in targets.items():
            lines.append(f'  [branch_targets.{branch}]')
            for key, value in row.items() if isinstance(row, dict) else ():
                if key == 'always' and not problems:
                    lines += [f'    {standing.describe(entry["action"], dict(entry, branch=branch))}'
                              + standing.state(layers, entry['action'], dict(entry, branch=branch)) for entry in value]
                else:
                    lines.append(f'    {key} = {json.dumps(value, ensure_ascii=False)}')
        for name, site in (section(layers[0], ('sites',)) or {}).items():
            lines.append(f'  [sites.{name}] {json.dumps(site, ensure_ascii=False)}')
    for name in ACTIONS:
        if targets is not None and name in SUPERSEDED:
            continue
        effective = action_settings(layers, name)
        lines.append(f'  [actions.{name}]' + ('' if effective else ' (not set; asks)'))
        lines += [f'    {key} = {json.dumps(value, ensure_ascii=False)}  ← {origin(layer, src)}'
                  for key, (value, layer, src) in effective.items() if key != 'always']
        lines += [f'    {standing.describe(name, entry)}{standing.state(layers, name, entry)}'
                  for entry in effective.get('always', ([],))[0]]
    effective = advisor_settings(layers)
    lines.append('  [advisor]' + ('' if effective else ' (not set)'))
    lines += [f'    {key} = {json.dumps(value, ensure_ascii=False)}  ← {origin(layer, src)}'
              for key, (value, layer, src) in effective.items()]
    if layers[0].present and 'advisor' in layers[0].data:
        lines.append(f'    專案層的 [advisor] 不生效 ({layers[0].location})')
    import lat_spend
    try:
        found = lat_spend.limits(Path(args.workspace or Path.cwd()))
        lines.append('  [spend] ' + ', '.join(f'{key} = {lat_spend.dollars(value)}'
                                            for key, value in found.items() if value is not None))
    except ValueError as error:
        lines.append(f'  [spend] every new cost asks: {error}')
    print('\n'.join(lines))
    return 0


class Refused(ValueError):
    """The write was refused; nothing was changed."""


def session_of(args):
    return args.session_id or next(
        (os.environ[key] for key in SESSION_ENVS if os.environ.get(key)), None)


@contextmanager
def locked(lock_path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def settings_lock(target):
    """The one lock of a settings file: grants, standing yeses, the board and lat-preauth-apply all hold it."""
    return locked(target.with_name(f'.{target.name}.lock'))


def controller_workspace(args):
    """Where this controller's session record lives; `grant` has no --controller-workspace."""
    return Path(getattr(args, 'controller_workspace', None) or args.workspace or Path.cwd())


def action_repo(args):
    """The main checkout of the repo the action is in, when it is not the controller's own."""
    if not args.controller_workspace:
        return None
    workspace = Path(args.workspace or Path.cwd())
    top = git(workspace, 'rev-parse', '--show-toplevel')
    if not top:  # merge, push and deploy happen in a repository; the controller may be outside
        raise Refused(f'{workspace} is not in a Git repository; --workspace names the repo the '
                      'action is in')
    own = round_owner(args)[0]
    lat = shared_lat_dir(Path(top))
    return None if lat.resolve() == shared_lat_dir(own).resolve() else lat.parent


def round_owner(args):
    """(project folder, session ID) the write belongs to: the Git top level, or a controller's
    folder outside Git, whose own .lat holds its session records (locate_project)."""
    root, session = project_folder(controller_workspace(args)), session_of(args)
    if not session or not DECISION_ID.fullmatch(session):
        raise Refused('no valid session ID (--session-id, $ANTIGRAVITY_CONVERSATION_ID, '
                      '$CLAUDE_CODE_SESSION_ID or $CODEX_THREAD_ID)')
    return root, session


def session_lock(top, session):
    """Serialize writes to this session’s preauth records."""
    return shared_lat_dir(top) / 'v2/watch' / f'{session}.lock'


def records_path(top, session, round_number):
    return shared_lat_dir(top) / 'v2/preauth-records' / f'{session}-r{round_number}.jsonl'


def append_record(top, session, round_number, entry):
    return append_result(records_path(top, session, round_number), entry)


def append_result(path, entry):
    original = _current_bytes(path)
    entry = dict(at=datetime.now(timezone.utc).isoformat(timespec='seconds'), **entry)
    text = (original or b'').decode('utf-8') + json.dumps(entry, ensure_ascii=False) + '\n'
    write_text_atomic(path, text, expected=original)
    return path


def restore(path, original, written):
    """Undo one write of ours; `original` None means the file did not exist."""
    if original is None:
        if path.read_bytes() != written:
            raise ValueError(f'{path} changed after our write')
        path.unlink()
    else:
        write_text_atomic(path, original.decode('utf-8'), expected=written)


def reason_keys(reason):
    """What makes a reason the same one later: the text, but without the clock of an hours window and
    the counts of a failed QA, and one key per held commit. Stored by `ask`, compared by `do`."""
    text = ' '.join(reason.split())
    if found := re.match(r'now \d\d:\d\d is outside (.*)', text):
        return [f'outside hours {found[1]}']
    if found := re.match(r'QA row (\d+) for (.+?) ended with \d+ FAIL', text):
        return [f'qa fail: row {found[1]} of {found[2]}']
    if found := re.match(r'held commits .*?releases them: (.*)', text):
        return [f'held {sha}' for sha in re.findall(r'\b[0-9a-f]{12}\b', found[1])]
    return [text]


def open_reasons(action_line, workspace, sid, controller=None):
    """For the question card of `merge|push <branch> [commit]` or `deploy-* [commit]`: the action
    line with its commit pinned to a full SHA, every reason the check holds against it now, fixable
    or not, the declared --cannot-fix text, and the reasons' kinds. Raises while the agent still has a
    reason to fix: the card's yes could not run."""
    action, branch, site, commit = split_action(action_line)
    if action not in (*BRANCH_ACTIONS, *DEPLOY_ACTIONS, DEPLOY):
        return action_line, [], None, []
    branch = short_branch(branch) if branch else branch
    layers, wrong, _, _ = load_layers(workspace)
    if why := superseded_refusal(layers, action):
        raise ValueError(why)
    if action == DEPLOY and wrong:
        raise ValueError('fix the settings first: ' + '; '.join(wrong))
    if action == DEPLOY and not commit:
        raise ValueError(f'write the action as `{DEPLOY} <branch> <site> <commit>`')
    try:
        top = git(workspace, 'rev-parse', '--show-toplevel')
        if top:  # a yes to a name that moves would cover commits the user never saw
            ref = commit or (f'refs/heads/{branch}' if action == 'push' and branch else 'HEAD')
            commit = resolve_version(head_folder(action, workspace, Path(top)), ref) or commit
        result = evaluate(action, branch=branch, commit=commit, workspace=workspace, session=sid,
                          controller=controller, site=site)
        if action == DEPLOY:
            plan = deploy_plan(Path(top), layers, round_ledger(Path(top), sid), branch, commit)
            stop = [f'{reason} → {fix}' for _, reason, fix in plan.problems]
            if plan.site != site:
                stop.append(f'`{branch}` deploys to `{plan.site}`, not `{site}`')
            if stop:
                raise ValueError('no answer lets this deploy run: ' + '; '.join(stop))
    except DO_ERRORS as error:
        raise ValueError(f'cannot read why {action} is stopped, so the question would not show it: {error}')
    fixable = [(kind, reason, fix) for kind, reason, fix in zip(
        result['reason_kinds'], result['reasons'], result['reason_fixes']) if fix]
    # Missing records alone, or what the advisors and then a user's yes may cover, still get a card (#1070).
    if not result.get('escalated') and not card_may_waive(result, repo_top(workspace), branch, commit):
        raise ValueError(f'No question yet: the agent has to fix these before {action} can be asked about. '
                         + ' '.join(f'Agent fix first: {reason} → {fix}' for _, reason, fix in fixable)
                         + ' If no agent can fix one, or the user already agreed to an exception, run '
                         + declare_command(action, branch, commit, workspace) + ' and ask again.')
    return (' '.join(filter(None, (action, branch, site, commit))),
            [' '.join(reason.split()) for reason in result['reasons']], result.get('cannot_fix'),
            result['reason_kinds'])


def full_deploys(top, target):
    """Commits of the full successful deploys, oldest first, to a site (a SiteHistory) or to a
    deploy-prod target: what a rollback may go back to, here and in scripts/release.py. Raises like
    read_deploy_history."""
    def there(entry):
        return target.has(entry) if isinstance(target, SiteHistory) else (
            entry.get('action') == 'deploy-prod' and entry.get('target') == target)
    return [entry['commit'] for entry in read_deploy_history(top)
            if there(entry) and full_success(entry) and isinstance(entry.get('commit'), str)]


def deployed_to_production(top, commit, target):
    """Whether `commit` is one of the full_deploys to `target`."""
    try:
        return any(commit and same_commit(done, commit) for done in full_deploys(top, target))
    except (OSError, ValueError):
        return False


def short_branch(branch):
    """A branch without the ref, remote, force or refspec spelling around it."""
    return re.sub(r'^\+?(?:refs/)?(?:heads/|remotes/[^/]+/|origin/)?', '', (branch or '').split(':')[-1])


def branch_name(branch):
    return short_branch(branch).casefold()


def releases(workspace, branch, commit=None):
    """Whether pushing or merging into `branch` releases: main, a configured production branch, the
    release flow's (as of `commit`, else HEAD), or a refspec that may name one. A release flow that
    cannot be read counts as naming it."""
    configured = action_settings(load_layers(workspace)[0], 'deploy-prod').get('branches')
    if ':' in branch or branch_name(branch) in {
            *RELEASE_BRANCHES, *map(branch_name, configured[0] if configured else [])}:
        return True
    top = git(workspace, 'rev-parse', '--show-toplevel')
    try:
        flow = top and load_suite_gate().release_flow_of(Path(top), commit or 'HEAD')
    except (OSError, RuntimeError, ValueError):
        return True
    return bool(flow) and branch_name(branch) == branch_name(flow['production'])


# An answer that plainly refuses, for records made before a question stored its yes option.
# 不 alone also opens a yes (「不等，做完就上線」), so it needs the act or the end of the sentence.
REFUSAL = re.compile(r'(?:(?:選\s*)?[A-Z]\s*[.、，,：:)）]?\s*)?(?:(?:先|暫時?)?(?:不要|不用|不併|不合併|不推|不上|'
                     r'不部署|不裝|不安裝|不做|不發|不同意|不行|不可以|別推|別併|別合併|別上|別部署)|暫緩|否(?![則定])|'
                     r'取消|拒絕|改天|之後再|不(?=$|[，。,.!！])|no\b|don\'t|do not)', re.I)


def answer_line(path, header):
    """(the latest answer, its time). An answer that is only a letter is read as that option's text."""
    found = sections(path.read_text(encoding='utf-8'), '答覆') or sections(
        path.read_text(encoding='utf-8'), '真人答覆')
    if not found:
        return '', None
    lines = found[-1]
    text = one_line(recorded(lines))
    options = re.search(r'^- options: (.*)$', header, re.M)
    if options and re.fullmatch(r'[A-Z]', text):
        labels = dict(option.strip().partition(' ')[::2] for option in options[1].split(' / '))
        text = f'{text} {labels.get(text, "")}'
    stamp = re.search(r'(\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:\d\d)?)?)）', lines[0])
    return text, stamp and stamp[1]


def answer_time(stamp, said_no):
    """A sortable time. One without a zone is Taiwan time; a bare date puts a no last on its day."""
    if not stamp:
        return datetime.min.replace(tzinfo=timezone.utc)
    if len(stamp) == 10:
        stamp += 'T23:59:59' if said_no else 'T00:00:00'
    moment = datetime.fromisoformat(stamp.replace('Z', '+00:00'))
    return moment if moment.tzinfo else moment.replace(tzinfo=ZoneInfo('Asia/Taipei'))


def recorded_order(decisions):
    """{(entry, question ID): its place in the panel journal beside `decisions`}, where entry is
    `upsert_question` (asked) or `recorded_question` (answered). Answer headings carry whole seconds;
    the journal's lines are in the order things happened."""
    places = {}
    try:
        with open(decisions.parent / 'panel-journal.jsonl', encoding='utf-8') as journal:
            for number, line in enumerate(journal):
                if '_question"' not in line:
                    continue
                try:
                    found = json.loads(line)
                    places.update({(entry, found[entry]): number
                                   for entry in ('upsert_question', 'recorded_question') if entry in found})
                except (ValueError, TypeError):
                    continue
    except (OSError, UnicodeDecodeError):
        return {}
    return places


def answered_later(yes, no):
    """Whether the `(time, journal folder, journal place)` of a yes is after that of a no. In the same
    second only one journal can tell; when it cannot, the no wins."""
    later, earlier = (moment.replace(microsecond=0) for moment in (yes[0], no[0]))
    if later != earlier:
        return later > earlier
    return yes[1] == no[1] and None not in (yes[2], no[2]) and yes[2] > no[2]


def asked_time(header):
    """When the question was last put to the user; one that does not say counts as after every yes."""
    try:
        times = [datetime.fromisoformat(found) for found in
                 re.findall(r'^- (?:asked|reopened)-at: (\S+)$', header, re.M)]
        return max(times)
    except (TypeError, ValueError):
        return datetime.max.replace(tzinfo=timezone.utc)


def user_objection(decisions, top, action, branch, commit, site=None):
    """The question that keeps this action with the user, or None. A no, or a question still pending
    or withdrawn unanswered, holds the commit it asked about and every later commit containing it,
    until the user says yes, after that no or after that question was asked, to a commit that
    contains it. A record without a stored yes option holds only its own commit, and only when
    pending or plainly refusing. One about a commit this repository does not have holds nothing. An
    answer about a deploy speaks for its own `site` only."""
    def tree(version):
        return git(top, 'rev-parse', '--verify', '--quiet', f'{version}^{{tree}}')

    def same(one, other):
        return one == other or tree(one) is not None and tree(one) == tree(other)

    def contains(later, earlier):
        return same(later, earlier) or git(top, 'merge-base', '--is-ancestor', earlier, later) is not None

    version = commit and resolve_version(top, commit)
    if not version:
        return None
    # The controller's records, and those of the repository the action runs in.
    folders = {folder.resolve(): folder for folder in (Path(decisions), shared_lat_dir(top) / 'decisions')}
    held, yeses = [], []
    for folder in folders.values():
        places = recorded_order(folder)
        for path in sorted(folder.glob('*.md')):
            try:
                found = read_decision_action(path)
                status = read_decision_status(path).status
                header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
                if (not found or found[0] != action or branch_name(found[1]) != branch_name(branch)
                        or action == DEPLOY and read_action_site(path) != site
                        or status not in ('pending', 'withdrawn', *HUMAN_ANSWERED)):
                    continue
                elsewhere = re.search(r'^- action-workspace: (.+)$', header, re.M)
                where = Path(elsewhere[1]) if elsewhere else folder.parent.parent
                if shared_lat_dir(where).resolve() != shared_lat_dir(top).resolve():
                    continue
                asked = found[2] and resolve_version(top, found[2])
                unanswered = status in ('pending', 'withdrawn')
                text, stamp = ('', None) if unanswered else answer_line(path, header)
            except (OSError, UnicodeDecodeError):
                continue
            if not asked:
                continue
            offer = read_offer(path)
            if unanswered:
                said_no = None
            elif offer:
                try:
                    require_yes(path, offer)
                    said_no = False
                except (Refused, IndexError):
                    said_no = True
            elif REFUSAL.match(text):
                said_no = True
            else:
                continue
            entry = 'upsert_question' if said_no is None else 'recorded_question'
            when = (asked_time(header) if said_no is None else answer_time(stamp, said_no),
                    folder.resolve(), places.get((entry, path.stem)))
            if said_no is False:
                yeses.append((when, asked))
            else:
                holds = contains(version, asked) if offer else same(version, asked)
                if holds:
                    held.append((when, path.stem, asked, said_no, status))
    for when, stem, asked, said_no, status in held:
        if not any(answered_later(later, when) and contains(yes, asked) for later, yes in yeses):
            if status == 'withdrawn':
                return (f'the user was asked in {stem}, which was withdrawn unanswered; ask the user again with a '
                        'new card')
            return (f'{stem} on this is still the user\'s to answer' if said_no is None
                    else f'the user did not say yes on {stem}')
    return None


def cmd_objection(args):
    top = Path(args.workspace or Path.cwd())
    print(json.dumps({'objection': user_objection(args.decisions, top, args.action, args.branch, args.commit)}))
    return 0


def advisor_blocker(action_line, workspace, sid, decisions, controller=None):
    """Why only the user may approve this action now, or None when two advisors' yes is enough."""
    action, branch, site, commit = split_action(action_line)
    if action not in (*BRANCH_ACTIONS, *DEPLOY_ACTIONS, DEPLOY):
        return f'{action} is not an action advisors settle'
    try:
        top = git(workspace, 'rev-parse', '--show-toplevel')
        if not top:
            return f'{workspace} is not in a Git repository'
        top = Path(top)
        version = resolve_version(head_folder(action, workspace, top), commit or 'HEAD')
        if action in BRANCH_ACTIONS and branch and releases(workspace, branch, version):
            return f'{action} into `{branch}` releases a new version, which the user confirms'
        if action == 'deploy-prod' and not deployed_to_production(
                top, version, deploy_target(action_settings(load_layers(top)[0], action))):
            return ('no successful deploy-prod of this commit to this target is in the deploy history, '
                    'so it is a first production deploy, which the user confirms')
        if action == DEPLOY:
            layers = load_layers(workspace)[0]
            where = (section(layers[0], ('sites',)) or {}).get(site)
            if where is None:
                return f'there is no site `{site}`'
            if where.get('production') and not deployed_to_production(top, version, site_history(layers, site)):
                return (f'no successful full deploy of this commit to `{site}` is in the deploy history, so it is a '
                        'first production deploy, which the user confirms')
        if objection := user_objection(decisions, top, action, branch, version or commit, site):
            return objection
        if action == 'merge' and version:
            folders = [top, Path(decisions).parent.parent, *([project_folder(controller)] if controller else [])]
            if recorded := recorded_objections(top, version, short_branch(branch), sid, folders):
                return f'advisors cannot waive: {"; ".join(recorded)}'
        result = evaluate(action, branch=branch, commit=commit, workspace=workspace, session=sid,
                          controller=controller, site=site)
    except DO_ERRORS as error:
        return f'cannot check what stops {action}: {error}'
    kinds = (*ADVISOR_KINDS, 'allow-false') if action == 'deploy-prod' else ADVISOR_KINDS
    other = [reason for reason, kind in zip(result['reasons'], result['reason_kinds']) if kind not in kinds]
    return f'advisors cannot waive: {"; ".join(other)}' if other else None


def settled_by_advisors(path):
    try:
        return read_decision_status(path).status == 'advisor-resolved'
    except (OSError, UnicodeDecodeError):
        return False


def require_advisor_yes(path, offer, blocker):
    """Refuse unless the advisors chose the offered yes option and may still answer for the user."""
    if blocker:
        raise Refused(f'{path.stem} was settled by advisors, who cannot approve this: {blocker}. Ask the user')
    header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
    chosen = re.search(r'^- choice: ([A-Z]) (.*)$', header, re.M)
    if (offer['version'] != offer['revision'] or not chosen or chosen[1] != offer['letter']
            or plain_option(chosen[2]) != plain_option(offer['label'])):
        raise Refused(f'the advisors did not choose {offer["letter"]}「{offer["label"]}」 on {path.stem}, '
                      'the option that means yes, so the command was not run')


def read_offer(path):
    """What `ask --action` stored in the record's header, else None."""
    try:
        header = path.read_text(encoding='utf-8').split('\n## ', 1)[0]
        letter, label = re.search(r'^- confirm-option: ([A-Z]) (.*)$', header, re.M).groups()
        always = re.search(r'^- always-option: ([A-Z]) (.*)$', header, re.M)
        scope = re.search(r'^- always-scope: (.*)$', header, re.M)
        never = re.search(r'^- always-never: (.*)$', header, re.M)
        return dict(letter=letter, label=label.strip(), always=always and always.groups(),
                    scope=scope and json.loads(scope[1]), no_scope=never and never[1],
                    reasons=set(json.loads(re.search(r'^- action-reasons: (.*)$', header, re.M)[1])),
                    revision=re.search(r'^- offer-revision: (r\d+)$', header, re.M)[1],
                    version=re.search(r'^- version: (r\d+)$', header, re.M)[1])
    except (OSError, UnicodeDecodeError, AttributeError, TypeError, ValueError):
        return None


def plain_option(text):
    """An option label or an answer without what varies between how they are written."""
    return ' '.join(re.sub(r'（建議）|\(建議\)', '', text).split()).rstrip('。. ')


# What makes a remark more than a note on the yes: it turns it down or puts it off, sets a
# condition, asks, doubts, narrows or widens what the card said, or names a time.
REMARK_DOUBT = re.compile(
    r'不|別|勿|未|暫|緩|先|停|取消|拒|否|免|算了|改天|之後再|晚點|等|下[個次週周月]|'
    r'如果|若|除非|只要|前提|的話|但|然而|可是|再[說看]|看看|'
    r'大概|可能|也許|或|應該|好像|還是|嗎|呢|吧|[?？]|'
    r'只|僅|部分|其中|除了|一併|連同|以外|另|'
    r'明天|後天|今天|今晚|晚上|早上|上午|中午|下午|凌晨|週[一二三四五六日末]|周[一二三四五六日末]|星期|'
    r'\d+\s*(?:[:：點月號日天]|分鐘|小時)|'
    r'(?i:\b(?:no|not|but|if|unless|later|wait|tomorrow|tonight|after|before|only|except)\b|don\'t)')
REMARK_TARGETS = re.compile(r'(?i:\b(?:main|master|dev|preview|production|release|hotfix|branch)\b)|分支|'
                            r'正式|測試[版站]|預覽')
REMARK_ACTIONS = dict(merge='合併', push='推送|推', deploy='部署|上線', release='發布|發版', install='安裝')
# A letter standing alone names an option.
REMARK_LETTER = re.compile(r'(?<![A-Za-z0-9_])[A-Za-z](?![A-Za-z0-9_])')


# Listing risky words never ends, so a clause of a remark is kept only when it is a known harmless
# one: agreement, or a small chore on the side. Anything else is the user's to say again.
REMARK_ACK = re.compile(r'好(?:的|喔|啊)?|可以|同意|沒問題|沒錯|確認|(?i:ok)|謝謝|謝謝你|辛苦了|麻煩了|就這樣|照做|了解')
# A closed form, matched whole: a free tail would carry a delay, a condition or a withdrawal.
REMARK_CHORE = re.compile(
    r'(?:然後|之後|事後)?(?:記得|順便|麻煩(?:你)?|請|(?:合併|推送|部署|上線|做)?(?:完成|完|好)(?:之後|後)?(?:記得)?)?\s*'
    r'(?:回報|通知我|告訴我|跟我說|寫(?:交付)?紀錄|開(?:個|一張)?票|關票|更新文件|清(?:掉|理)舊資料夾)(?:給我)?(?:一下)?')
REMARK_RESTATED = dict(merge='合併', push='推送|推', deploy='部署', release='發布', install='安裝')


def restated(action):
    return '|'.join(words for name, words in REMARK_RESTATED.items() if action.startswith(name)) or '(?!)'


def harmless(text, action):
    """Whether every clause of `text` agrees or names a chore on the side."""
    verbs = restated(action)
    clauses = [clause.strip() for clause in re.split(r'[，,。；;、！!（）()．.：:~～\n]+', text)]
    return all(REMARK_ACK.fullmatch(clause) or REMARK_CHORE.fullmatch(clause)
               or re.fullmatch(rf'(?:就)?(?:直接)?(?:{verbs})(?:到|進)?', clause) for clause in clauses if clause)


def remark_problem(remark, letter, header):
    """Whether what follows the yes option is more than a note the controller can act on."""
    text = without_no_ask(remark).translate(FULL_WIDTH)
    found = action_words(header)
    action, branch, commit = found or ('', None, None)
    # The card's own commit and branch may be named; any other target is another question.
    for sha in re.findall(r'(?<![0-9A-Za-z])[0-9a-f]{7,40}(?![0-9A-Za-z])', text):
        if not commit or not same_commit(commit, sha):
            return True
        text = text.replace(sha, ' ')
    if branch:
        text = re.sub(rf'(?<![\w/-]){re.escape(short_branch(branch))}(?![\w/-])', ' ', text)
    # 「做吧」 and the card's own action with 吧 urge the yes on; as a whole clause 吧 is no doubt.
    edge = r'，,。；;、！!（）()\s'
    text = re.sub(rf'(?<![^{edge}])(?:就)?(?:做|{restated(action)})吧(?![^{edge}])', '', text)
    verbs = '|'.join(words for name, words in REMARK_ACTIONS.items() if not action.startswith(name))
    if re.search(r'#\d+', text) or re.search(verbs, text) or REMARK_TARGETS.search(text):
        return True
    labels = option_labels(dict(re.findall(r'^- ([\w -]+): (.+)$', header.split('\n## ', 1)[0], re.M)))
    said = bare(text)
    if any(key != letter and bare(label) and bare(label) in said for key, label in labels.items()):
        return True
    return bool(REMARK_DOUBT.search(text) or REMARK_LETTER.search(text)) or not harmless(text, action)


def field_value(lines, at, prefix):
    """The whole value of the record field at lines[at]: every line up to the next field or
    heading, empty ones included. The one reader of a recorded answer and its note."""
    value = [lines[at].removeprefix(prefix)]
    for more in lines[at + 1:]:
        if re.match(r'- |#{1,6} ', more):
            break
        value.append(more.removeprefix('  '))
    return '\n'.join(value).strip()


def recorded(lines, prefix='- 答覆：'):
    """The latest value of the field in `lines`, or ''."""
    at = next((at for at in reversed(range(len(lines))) if lines[at].startswith(prefix)), None)
    return '' if at is None else field_value(lines, at, prefix)


def one_line(answer):
    """Later lines of an answer are read like a remark after the first."""
    return '，'.join(line.strip() for line in answer.splitlines() if line.strip())


def yes_remark(answer, letter, label):
    """What the answer adds after option `letter`: '' for nothing, None when it does not open with it."""
    label = plain_option(label)
    if re.fullmatch(rf'(?:(?:選\s*)?(?i:{letter})(?:\s*[.、，,：:)）]?\s*{re.escape(label)})?|{re.escape(label)})',
                    plain_option(answer)):
        return ''
    said = answer.strip().removeprefix('其他：').strip()
    opening = re.match(rf'(?:(?:選\s*)?(?i:{letter})(?![A-Za-z0-9])(?:\s*[.、．:：)）]?\s*{re.escape(label)})?'
                       rf'|{re.escape(label)})', said)
    return said[opening.end():].strip().strip('，,。.、；;：:！!～~ ') if opening else None


def require_yes(path, offer):
    """Refuse unless the latest answer is to the offered revision and is an option that means yes (the
    plain one, or the standing one a card may add), alone or followed by a remark that changes nothing
    about it. Returns the note that came with it (the remark and the board's note), or ''."""
    letter, label = offer['letter'], plain_option(offer['label'])
    lines = sections(path.read_text(encoding='utf-8'), '答覆')[-1]
    revision = re.match(r'## 答覆（(r\d+)，', lines[0])
    if offer['version'] != offer['revision'] or not revision or revision[1] != offer['revision']:
        raise Refused(f'{path.stem} offered its reasons and yes option at revision {offer["revision"]}; the '
                      'question or its answer is at another revision. Ask again')

    answer, text = one_line(recorded(lines)), path.read_text(encoding='utf-8')
    for option, words in filter(None, (offer.get('always'), (letter, label))):
        remark = yes_remark(answer, option, words)
        if remark == '' or remark and not remark_problem(remark, option, text):
            break
    else:
        raise Refused(f'{path.stem} was not answered with {letter}「{label}」, the option that means yes, so the '
                      f'command was not run. The answer:「{answer}」. Ask again if the user still has to decide')
    return '\n'.join(filter(None, (remark, recorded(lines, '- 備註：'))))


def repo_flags(workspace, controller):
    return ''.join(f' {flag} {shlex.quote(str(value))}' for flag, value in
                   (('--workspace', workspace), ('--controller-workspace', controller)) if value)


def lat_command():
    return f"uv run --no-project python {shlex.quote(str(Path(__file__).with_name('lat.py').resolve()))}"


def declare_command(action, branch, commit, workspace=None):
    return (f'`{lat_command()} preauth check --action {action}'
            + (f' --branch {shlex.quote(branch)}' if branch else '')
            + (f' --commit {shlex.quote(commit)}' if commit else '')
            + f" --cannot-fix 'WHY'{repo_flags(workspace, None)}`")


def approved_do_command(action_line, key, workspace=None, controller=None):
    words = action_line.split()
    flags = ['--action', words[0], *(['--branch', words[1]] if words[0] in SWITCHES else []),
             '--commit', words[-1]]
    command = ' -- <command>'
    if words[0] == DEPLOY:
        layers, _, top, _ = load_layers(Path(workspace or Path.cwd()))
        plan = deploy_plan(top, layers, None, words[1], words[-1])
        flags += [f'--{plan.mode}'] if plan.mode != 'normal' else []
        command = ' <--partial or --full> -- <command>' if plan.runbook else ''
    return (f'`{lat_command()} preauth do {shlex.join(flags)} --question {key}'
            f'{repo_flags(workspace, controller)}{command}`')


def ask_again(action_line, *, workspace=None, controller=None, client=None, sid=None):
    """The whole `ask` command for an exception on this action, for the client of this session."""
    from lat_session import CLIENTS
    client = client or next((name for name, key in CLIENTS.items() if os.environ.get(key) == sid), None) or next(
        (name for name, key in CLIENTS.items() if os.environ.get(key)), 'codex')
    return (f"`{lat_command()} ask --client {client} --category other --subject none --action "
            f"{shlex.quote(action_line)} --confirm-option <LETTER>{repo_flags(workspace, controller)}` "
            'with the card on stdin')


def decision_path(top, record, decision):
    if not DECISION_ID.fullmatch(decision or ''):
        raise Refused(f'invalid decision record ID `{decision}`')
    workspace = Path(record.get('workspace', top))
    if ask := sys.modules.get('lat_ask'):
        return ask.decision(workspace, decision)
    return shared_lat_dir(workspace) / 'decisions' / f'{decision}.md'


def sections(text, heading):
    """Lines of every `## <heading>…` section, in order."""
    found, inside = [], False
    for line in text.split('\n'):
        if line.startswith('## '):
            inside = line[3:].lstrip().startswith(heading)
            if inside:
                found.append([line])
            continue
        if inside:
            found[-1].append(line)
    return found


# The one reading of an answer, for grants, booking, book-spend and the replies the advisors see.
# Words that put off or refuse, after an option letter or a yes.
PUT_OFF = re.compile(r'先不|(?<!要)不要|不用|不買|不行|不可|不同意|暫緩|取消|下個?月|改天|之後再|晚點|別[推併做買上]')
# What follows the letter when it plainly puts the choice off; other remarks with such words may
# only set a condition (「不用再問我」, 「但不要超過 40」), so they are unreadable, not a no.
PLAIN_NO = re.compile(r'(?:還是)?(?:先不|暫時?不|暫緩|取消|不要(?!超過|再)|不用(?!再)|不買|不做|不行|不可|不同意|改天|之後再|下個?月|晚點)')
ASKS_BACK = re.compile(r'[?？]\s*[」』]?\s*$|嗎\s*[。」]?\s*$|會不會|能不能')
YES_WORDS = re.compile(r'直接做(?=\s*(?:$|[，,。.！!]))|好(?![像不嗎])|可以(?!嗎)|同意|允許|確認|沒問題|對(?![了於])|行(?![不嗎])|就照|照做|照這|安裝並|(?:ok|yes)\b', re.I)
SEVERAL = re.compile(r'(?<![A-Za-z])([A-Za-z])\s*(?:[+＋&＆/／、,，]|和|與|跟|及|或[是者]?|還是|or\b|and\b)\s*'
                     r'(?:選\s*)?([A-Za-z])(?![A-Za-z0-9-])')
FULL_WIDTH = str.maketrans({chr(code): chr(code - 0xfee0) for code in (*range(0xff21, 0xff3b), *range(0xff41, 0xff5b))})
LETTER = re.compile(r'(?:選\s*)?([A-Za-z])(?![A-Za-z0-9-])')


def squeezed(text):
    """An option's words without what differs between a label and the answer repeating it."""
    return re.sub(r'（建議）|\(建議\)|[\s.、，,。：:)）（(「」]', '', text)


def option_labels(data):
    return dict(re.findall(r'(?:^|[/／]\s*)([A-Z]) (.*?)(?=\s*[/／]\s*[A-Z] |$)', data.get('options', '')))


# Being told not to ask is no refusal (「A，不用再問我」).
NO_ASK = re.compile(r'(?<!要)(?:不用|不要|不必|無須|別)\s*再?\s*(?:重複|一直)?\s*(?:詢問|問)(?![題卷])(?:我|了|啦)*|(?<![我讓])(?:你)?自己決定(?:就好)?')


def without_no_ask(text):
    """`text` without the phrases that only say not to ask, before it is read for refusing words."""
    return NO_ASK.sub('', text)


# Words around a piece of an option that do not change which option it was cut from.
AROUND = re.compile(r'^(?:那就|就|還是|我要|我選)+|(?:就好|即可|了|啦|喔|哦|吧|呢|啊|的)+$')


def bare(text):
    """Only the letters, digits and characters of `text`."""
    return re.sub(r'[\W_]', '', text)


def cut_from_another(text, raw, offered):
    """Whether `text` is a piece of the words of an option other than the yes one (`offered`), or,
    on a card with no yes letter, of a refusing option: no hand-given letter may make it a yes."""
    said = bare(text)
    if not (core := AROUND.sub('', said)):
        return False
    others = [bare(label) for key, label in raw.items() if (key != offered if offered else refusing(label))]
    # A plain yes word stays one unless a label negates it (「不同意」).
    if YES_WORDS.fullmatch(said) and not any(no + said in label for label in others for no in '不別勿'):
        return False
    return any(piece in label for label in others for piece in (said, core))


def names_several(text, labels):
    """Whether `text` joins two options of the card, as in 「A 或 B」."""
    return any(a.upper() != b.upper() and {a.upper(), b.upper()} <= (set(labels) or {a.upper(), b.upper()})
               for a, b in SEVERAL.findall(text.translate(FULL_WIDTH)))


def refusing(words):
    return bool(PUT_OFF.search(words) or REFUSAL.match(words))


def read_choice(answer, data):
    """(kind, letter) of one answer to the record whose fields are `data`. Kinds: 'option' (the
    letter names what they chose), 'yes' (a yes naming no option), 'no' (refused or put off),
    'ambiguous' (two options, or an option or a yes together with refusing words: only the user can
    say which) and 'unreadable' (their own words naming no option, or a question about one). Only
    what the user added is judged: an option's own words never refuse it on a card that stores its
    yes letter, which is how an answer picked on the board reads."""
    answer = answer.strip().removeprefix('其他：').strip().strip('「」').strip()
    # Taken out of the answer and the labels alike, so a repeated label still matches.
    answer = without_no_ask(answer).strip()
    raw = {key: without_no_ask(label) for key, label in option_labels(data).items()}
    labels = {key: squeezed(label) for key, label in raw.items()}
    stored = any(data.get(key) for key in ('confirm-option', 'yes-option', 'option-costs'))
    words_only = squeezed(answer)
    # Several options ticked on the board.
    parts = answer.split('；')
    picked = len(parts) > 1 and all(squeezed(part) in labels.values() for part in parts)
    if not words_only:
        return 'unreadable', ''
    same = [key for key, label in labels.items() if label == words_only]
    offered = (data.get('confirm-option') or data.get('yes-option') or '').split(' ', 1)[0]
    if len(same) == 1:  # The option's own words, typed without its letter.
        label = raw[same[0]]
        # With no yes letter stored, only the words tell whether this option is the refusing one.
        if not stored and PUT_OFF.search(label) and not REFUSAL.match(label):
            return 'ambiguous', ''
        answer = f'{same[0]}. {label}'
    elif not picked and cut_from_another(answer, raw, offered):
        return ('no' if REFUSAL.fullmatch(words_only) else 'ambiguous'), ''
    elif len(words_only) >= 4 and any(words_only in label for label in labels.values()):
        unsure = refusing(words_only) or not stored and any(
            words_only in labels[key] and refusing(label) for key, label in raw.items())
        return ('ambiguous' if unsure else 'unreadable'), ''
    yes = YES_WORDS.match(answer)
    rest = answer[yes.end():].lstrip(' ，,、:：') if yes else answer
    found = LETTER.match(rest)
    letter = found[1].upper() if found else ''
    label = raw.get(letter, '')
    if not found and not picked and yes and len(same) != 1 and cut_from_another(rest, raw, offered):
        return ('no' if REFUSAL.match(answer) else 'ambiguous'), ''
    added, repeated = '', False
    if found:
        # What the user added: a board answer repeats the option's own words, which may say 不.
        said, words = squeezed(rest[found.end():]), squeezed(label)
        if words.startswith(said):
            repeated = said == words
            # A piece of the option's words that refuses may name the option or turn it down.
            if not repeated and refusing(said):
                return 'ambiguous', ''
        else:
            # A letter followed by the words of another option picks neither.
            after = bare(rest[found.end():])
            if after not in bare(label) and cut_from_another(after, raw, letter):
                return 'ambiguous', ''
            common = os.path.commonprefix([said, words])
            start = len(common) if len(common) >= 4 or common == words else 0
            added = said[start:]
            # Without the option's words to compare with, only a short remark or its opening counts.
            if label or len(added) <= 20:
                # A refusal may begin inside the words shared with the option and end after them.
                put_off = next((match for match in PUT_OFF.finditer(said) if match.end() > start), None)
            else:
                put_off = PUT_OFF.match(said, start)
            if put_off:
                if PLAIN_NO.match(said, start if put_off.start() >= start
                                  else put_off.start()):
                    return 'no', letter
                # The option's own refusing words, reworded (「不用問」), say nothing against it.
                own = said[put_off.start():put_off.end() + 1]
                return ('unreadable', letter) if len(own) > len(put_off[0]) and own in words else ('ambiguous', '')
    elif not picked:
        # Free words: a long instruction that says 不要 somewhere is not a no to the question.
        if REFUSAL.match(answer) or PUT_OFF.search(answer) and len(answer) <= 20:
            return ('no', '') if not yes else ('ambiguous', '')
        if PUT_OFF.search(answer):
            return 'ambiguous', ''
    # An option that is itself 「A＋B」 may be named with those words.
    if not repeated and not picked and not names_several(label, raw) and names_several(rest, raw):
        return 'ambiguous', ''
    if ASKS_BACK.search(added if found else answer):
        return 'unreadable', ''
    if found:
        # A card from before yes letters were stored has only the words to tell a no option.
        refuses = not stored and (REFUSAL.match(label) or label.startswith(('做法要改', '要改')))
        return ('no' if refuses else 'option'), letter
    return ('yes' if yes else 'unreadable'), ''


def ask_once_more(text):
    """Why an ambiguous answer settles nothing, with the command that puts the question to the user
    again. The new card names the record; `--category help` keeps it from the advisors."""
    answer, data = latest_answer(text)
    why = (f'the answer「{answer}」 does not say which was meant, so nothing is written or booked and '
           'ask the user once more')
    key = re.match(r'# (\S+)', text)
    if not key:
        return why
    key = key[1]
    stored = re.search(r'^## Original\n\n    (.+)$', text, re.M) or re.search(r'^## Card\n\n    (.+)$', text, re.M)
    card = json.loads(stored[1].splitlines()[0]) if stored else f'## {data.get("question", key)}'
    title, _, body = card.partition('\n')
    card = f'{title}\n\n重問 {key}：上次的回覆分不清是哪一個，請再選一次。\n{body}'
    letter = (data.get('confirm-option') or data.get('yes-option') or '').split(' ', 1)[0]
    return f'{why}:\n{ask_command(key, "的回覆分不清", data, letter, card)}'


def ask_command(key, tried, data, letter, card):
    """The `ask` command that puts `card` to the user, kept from the advisors by --category help."""
    from lat_session import CLIENTS
    client = next((name for name, variable in CLIENTS.items() if os.environ.get(variable)), 'codex')
    words = ['ask', '--client', client, '--category', 'help', '--tried', f'{key} {tried}',
             '--subject', data.get('subject', 'none')]
    if letter:
        words += ['--confirm-option', letter]
    for option, cost in json.loads(data.get('option-costs', '{}')).items():
        words += ['--option-cost', f'{option}={cost}']
    return f"{lat_command()} {shlex.join(words)} <<'CARD'\n{card.rstrip()}\nCARD"


def latest_answer(text):
    """(the latest answer of a record, the record's fields)."""
    answer = one_line(recorded(text.split('\n')))
    return answer, dict(re.findall(r'^- ([\w -]+): (.+)$', text.split('\n## ', 1)[0], re.M))


def chosen(text):
    """(kind, letter, answer, fields) of the latest answer, read by read_choice."""
    answer, data = latest_answer(text)
    return (*read_choice(answer, data), answer, data)


def latest_note(text):
    """The 備註 that came with the latest answer, or ''."""
    lines = text.split('\n')
    at = next((at for at in reversed(range(len(lines))) if lines[at].startswith('- 答覆：')), None)
    if at is None:
        return ''
    end = next((end for end in range(at + 1, len(lines)) if lines[end].startswith('## ')), len(lines))
    return one_line(recorded(lines[at:end], '- 備註：'))


def plain_choice_problem(text, letter):
    """Why the latest answer and its note are more than a plain choice of option `letter`, which
    spending and standing grants need: a remark there follows the rule of an action question."""
    answer, data = latest_answer(text)
    note = latest_note(text)
    labels = {key: plain_option(label) for key, label in option_labels(data).items()}
    said = plain_option(answer.strip().removeprefix('其他：').strip().strip('「」'))
    label = labels.get(letter, '')
    # The words of the option, also without the explanation in brackets after them.
    words = '|'.join(map(re.escape, dict.fromkeys(filter(None, (label, re.sub(r'（[^（）]*）$', '', label))))))
    opening = re.match(rf'(?:(?:我?[選要]\s*)?(?i:{letter})(?![A-Za-z0-9])'
                       + (rf'(?:\s*[.、．:：)）]?\s*(?:{words}))?|{words})' if words else ')'), said)
    # Several options ticked on the board: never one choice.
    ticked = [part for part in map(plain_option, said.split('；'))
              if part in labels.values() or re.match(rf'(?:{"|".join(labels) or "(?!)"})(?![A-Za-z0-9])', part)]
    # Without the option in front, the whole answer is the remark, after a plain yes word.
    if opening:
        rest = said[opening.end():]
    elif harmless(without_no_ask(said), ''):
        rest = ''
    elif yes := YES_WORDS.match(said):
        rest = re.sub(rf'^[\s，,、:：]*(?i:{letter})(?![A-Za-z0-9])', '', said[yes.end():])
    else:
        rest = said
    rest = rest.strip('，,。.、；;：:！!～~ ')
    if len(ticked) < 2 and not any(part and remark_problem(part, letter, text) for part in (rest, note)):
        return None
    shown = f'「{answer}」' + (f' with the 備註「{note}」' if note else '')
    return (f'the answer {shown} says more than which option, so nothing is written or booked. '
            f'{ask_once_more(text)}')


def yes_problems(text):
    """Why the record's latest answer is not a yes, which alone may write a setting."""
    data = latest_answer(text)[1]
    offered = (data.get('confirm-option') or data.get('yes-option') or '').split(' ', 1)[0]
    if not offered:
        return [ask_with_yes_stored(text)]
    kind, letter, answer, data = chosen(text)
    if kind == 'yes' or (kind == 'option' and letter == offered):
        problem = plain_choice_problem(text, offered)
        return [problem] if problem else []
    if kind in ('ambiguous', 'unreadable'):
        return [ask_once_more(text)]
    return [f'the answer「{answer}」 is not a yes, so it writes nothing']


# The template's blanks, which `ask` refuses until the controller has filled them in.
YES_PLACEHOLDER, FILL_IN = 'YES_LETTER', '（填入'


def ask_with_yes_stored(text):
    """Why a card storing no yes letter writes no standing setting, with a template that asks again
    with one stored. The tool never guesses which option means yes: the controller writes both."""
    key = re.match(r'# (\S+)', text)
    key = key[1] if key else 'D?'
    card = (f'## 重問 {key}'[:43] + f'\n\n重問 {key}：原題沒有記下哪個選項代表同意，請再選一次。\n\n'
            f'- A. {FILL_IN}：選項一的意思）\n- B. {FILL_IN}：選項二的意思）')
    return (f'{key} stores no yes option, so it can never write a standing grant or a limit. Ask again with '
            f'this card: write what each option means, and replace {YES_PLACEHOLDER} with the letter of the yes '
            'option, which must be the one that allows the thing:\n'
            f'{ask_command(key, "沒有記下同意選項", {}, YES_PLACEHOLDER, card)}')


def named_limit_problems(text, amounts):
    """A spending limit needs more than a `- grant:` line, which the controller writes: the option
    the user chose, as they saw it, names each new amount in dollars."""
    kind, letter, _, data = chosen(text)
    label = option_labels(data).get(letter, '') if kind == 'option' else ''
    named = [float(a or b) for a, b in re.findall(r'(?:US\$|\$|USD\s*)\s*(\d+(?:\.\d+)?)|'
                                                  r'(\d+(?:\.\d+)?)\s*(?:美元|美金|USD)', label)]
    problems = []
    for key, value in amounts.items():
        word = '單次' if key == 'per_case_usd' else '每月'
        after = re.search(rf'{word}\D{{0,6}}(\d+(?:\.\d+)?)', label)
        if value not in named or (after and float(after[1]) != value):
            problems.append(f'the option the user chose does not name {key} = {value:g} US dollars')
    return problems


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


def grant_words(layer, action, values):
    words = [layer, action]
    for key in (*GRANT_KEYS, 'branch', *SWITCHES.values(), 'close', 'site', *SPEND_KEYS):
        if key in values:
            value = values[key]
            words.append(f'{key}=' + (value if isinstance(value, str) else ','.join(value) if isinstance(value, list)
                                      else str(value).lower() if isinstance(value, bool) else f'{value:g}'))
    return words


def parse_grant(line):
    """(layer, action, {key: value text}) from a `- grant:` line, or None if it repeats a key."""
    words = line.split(':', 1)[1].split()
    if len(words) < 2:
        return None
    pairs = [word.split('=', 1) if '=' in word else [word, None] for word in words[2:]]
    values = dict(pairs)
    return None if len(values) != len(pairs) else (words[0], words[1], values)


def grant_problems(text, layer, action, values):
    wanted = grant_words(layer, action, values)
    wanted = (wanted[0], wanted[1], dict(word.split('=', 1) for word in wanted[2:]))
    lines = [line for section in sections(text, '核准範圍') for line in section
             if re.match(r'^- grant:', line)]
    if not lines:
        return ['the approved-scope section (## 核准範圍) has no `- grant:` line']
    if any(parse_grant(line) == wanted for line in lines):
        return []
    return [f'no `- grant:` line matches `- grant: {" ".join(grant_words(layer, action, values))}`'
            f'; found: ' + ' | '.join(line.strip() for line in lines)]


def parse_time(value):
    try:
        moment = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return moment if moment.tzinfo else None


def toml_value(value):
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, list):
        return '[' + ', '.join(map(toml_value, value)) + ']'
    if isinstance(value, dict):
        return '{' + ', '.join(f'{key} = {toml_value(item)}' for key, item in value.items()) + '}'
    return json.dumps(value, ensure_ascii=False)


TABLE_HEADER = re.compile(r'^\s*\[\s*([^\[\]]+?)\s*\]\s*(?:#.*)?$')


def parses(text):
    try:
        tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return False
    return True


def assignment(key, value):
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


def header_pattern(path):
    return re.compile(r'\s*\.\s*'.join(
        rf"""(?:{re.escape(part)}|"{re.escape(part)}"|'{re.escape(part)}')""" for part in path))


def without_table_array(text, path):
    """`text` without its [[path]] tables, keeping their comments: the key is about to be written as one
    value, and TOML takes only one of the two forms."""
    header, kept, inside = header_pattern(path), [], False
    for line in text.splitlines(keepends=True):
        if line.lstrip().startswith('['):
            found = TABLE_ARRAY.match(line)
            inside = bool(found and header.fullmatch(found[1]))
        if not inside:
            kept.append(line)
        elif comment := line_comment(line):
            kept.append(comment + '\n')
    return ''.join(kept)


TABLE_ARRAY = re.compile(r'^\s*\[\[\s*([^\[\]]+?)\s*\]\]\s*(?:#.*)?$')


def edit_section(text, path, values):
    """Set `values` inside the table named by `path` and leave every other byte of `text` alone;
    a value of None deletes the key. A key written as [[path.key]] tables becomes one value."""
    for key in values:
        text = without_table_array(text, (*path, key))
    lines = text.splitlines(keepends=True)
    header = header_pattern(path)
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


def write_file_layer(path, table, values):
    """Validate the resulting document before replacing any bytes."""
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
        raise Refused('; '.join(problems) + '; fix it by hand first')
    updated = edit_section(text, table, values)
    target = data
    for part in table:
        target = target.setdefault(part, {})
    target.update(values)
    try:
        result = tomllib.loads(updated)
    except tomllib.TOMLDecodeError:
        result = None
    if result != data or validate(result, str(path)):
        raise Refused(f'could not edit [{".".join(table)}] in {path} without touching other settings')
    return original, write_text_atomic(path, updated, expected=original)


def superseded_grant(args, target):
    """Refuse a project grant of an action [branch_targets] replaced: it would change nothing."""
    if args.layer == 'project' and args.action in SUPERSEDED and branch_targets(
            [file_layer('project', target)[0]]) is not None:
        raise Refused(f'{target} uses [branch_targets], which replaced [actions.{args.action}], so this grant would '
                      f'have no effect. Use --action {BRANCH_TARGET} --branch <branch> --set '
                      f'<{"|".join(SWITCHES.values())}>=<true|false>')


BRANCH_TARGET = 'branch-target'


def switch_grant(args):
    """{'branch', the switch: its value} from --branch and --set, or {'branch', 'close': an action, 'site'}
    from --close-always."""
    if args.close_always:
        if (args.layer != 'project' or args.action != BRANCH_TARGET or not args.branch or args.allow or args.branches
                or args.set or bool(args.site) != (args.close_always == DEPLOY)):
            raise Refused(f'one standing yes is closed with --layer project --action {BRANCH_TARGET} --branch '
                          f'<branch> --close-always <{"|".join(SWITCHES)}>, plus --site <site> for {DEPLOY} only')
        return {'branch': args.branch, 'close': args.close_always, **({'site': args.site} if args.site else {})}
    if args.site:
        raise Refused('--site goes with --close-always')
    key, _, value = (args.set or '').partition('=')
    if args.layer != 'project' or args.action != BRANCH_TARGET or not args.branch or args.allow or args.branches:
        raise Refused(f'a branch switch is written with --layer project --action {BRANCH_TARGET} --branch <branch> '
                      f'--set <{"|".join(SWITCHES.values())}>=<true|false>, and takes nothing else')
    if key not in SWITCHES.values() or value not in ('true', 'false'):
        raise Refused(f'--set takes one of {", ".join(SWITCHES.values())}, then =true or =false')
    return {'branch': args.branch, key: value == 'true'}


def branch_row(target, branch):
    """The branch's own table in the project file, or a refusal."""
    layer, wrong = file_layer('project', target)
    if wrong:
        raise Refused('; '.join(wrong) + '; fix it by hand first')
    if branch_targets([layer]) is None:
        raise Refused(f'{target} has no [branch_targets]; this project still uses [actions.*]')
    row = branch_targets([layer]).get(branch)
    if row is None:
        raise Refused(f'[branch_targets] in {target} does not list `{branch}`')
    return row


def standing_edit(target, branch, action, site=None):
    """The branch's standing yeses with the one for this action (for a deploy, to this site) closed."""
    from lat_preauth_always import close_action
    entries = branch_row(target, branch).get('always', [])
    ended = close_action(entries, action, current_time().isoformat(timespec='seconds'), site)
    if ended == entries:
        raise Refused(f'`{branch}` has no open standing yes to {action}' + (f' to `{site}`' if site else ''))
    return ended


def switch_edit(target, top, branch, key, value):
    """Refuse a switch this branch cannot have; return the standing yeses it leaves, or None when it
    closes none."""
    row = branch_row(target, branch)
    if value and key == 'auto_deploy' and 'site' not in row:
        raise Refused(f'`{branch}` has no site, so auto_deploy stays false')
    if value and key == 'auto_push' and releases(top, branch):
        raise Refused(PUSH_ASKS)
    if value:
        return None  # Told to ask: earlier standing yeses to this action on this branch end.
    from lat_preauth_always import close_action
    action = next(name for name, switch in SWITCHES.items() if switch == key)
    entries = row.get('always', [])
    ended = close_action(entries, action, current_time().isoformat(timespec='seconds'))
    return ended if ended != entries else None


def cmd_grant(args):
    spend = {key: value for key in SPEND_KEYS if (value := getattr(args, key, None)) is not None}
    if args.action not in (*ACTIONS, 'spend', BRANCH_TARGET):
        raise Refused(f'`{args.action}` is not a pre-authorizable action; known: '
                      f'{", ".join(ACTIONS)}, spend, {BRANCH_TARGET}')
    if bool(spend) != (args.action == 'spend') or (spend and (args.allow or args.branches)):
        raise Refused('spending limits are written with --action spend and --per-case-usd and/or '
                      '--per-month-usd, and take nothing else')
    values = dict(spend)
    if args.action == BRANCH_TARGET or args.branch or args.set or args.close_always or args.site:
        values.update(switch_grant(args))
    if args.allow is not None:
        values['allow'] = args.allow == 'true'
    if args.branches:
        if args.action in STANDING_ACTIONS:
            raise Refused(f'--branches is not for {args.action}')
        values['branches'] = args.branches
    if not values:
        raise Refused('nothing to write: give --allow and/or --branches, or a spending limit')
    top, session = round_owner(args)
    target = global_path() if args.layer == 'global' else shared_lat_dir(top) / 'preauth.toml'
    superseded_grant(args, target)
    # The session lock also serializes this round's log; the file lock covers other sessions.
    with locked(session_lock(top, session)), settings_lock(target):
        return grant_locked(args, top, session, target, values)


def grant_locked(args, top, session, target, values):
    superseded_grant(args, target)  # The project may have changed over while this waited for the lock.
    record, round_number = current_round(top, session)
    source = decision_path(top, record, args.source)
    problems, text = human_answer_problems(source)
    if text:
        problems += yes_problems(text) + grant_problems(text, args.layer, args.action, values)
        if args.action == 'spend':
            problems += named_limit_problems(text, values)
    if problems:
        raise Refused('; '.join(problems))
    if note := latest_note(text):
        print(f'備註：{note}')
    amounts = {key: values[key] for key in SPEND_KEYS if key in values}
    values['source'] = args.source
    table = ('spend',) if amounts else ('actions', args.action)
    line = ' '.join(grant_words(args.layer, args.action, values))
    if args.action == BRANCH_TARGET:
        table = ('branch_targets', values.pop('branch'))
        if action := values.pop('close', None):
            values = {'always': standing_edit(target, table[1], action, values.get('site'))}
        elif (ended := switch_edit(target, top, table[1], *next(iter(values.items())))) is not None:
            values['always'] = ended
            line += ' (closes its standing yeses)'
    if args.layer == 'project' and values.get('allow') is False:  # Told to ask: earlier standing yeses end.
        from lat_preauth_always import close
        entries = (section(file_layer('project', target)[0], table) or {}).get('always', [])
        ended = close(entries, None, current_time().isoformat(timespec='seconds'))
        if ended != entries:
            values['always'] = ended
            line += ' (closes its standing yeses)'
    before, written = write_file_layer(target, table, values)
    try:
        append_record(top, session, round_number,
                      dict(kind='grant', grant=line, source=args.source, file=str(target)))
        if amounts:
            import lat_spend
            lat_spend.approve(target, amounts)
    except (OSError, ValueError) as error:
        # A grant that report cannot list must not stay in effect.
        try:
            restore(target, before, written)
        except (OSError, ValueError) as undo:
            raise ValueError(f'granted {line} to {target} but could not log it ({error}) nor '
                             f'undo it ({undo}); remove it by hand') from None
        raise ValueError(f'could not log the grant ({error}); {target} was restored') from None
    print(f'granted {line} (source {args.source}) → {target}')
    return 0


def cmd_spend(args):
    """Book a charge the user approved in words the tool could not read, or release an advisor
    booking of an overruled settlement."""
    import lat_spend
    top, session = round_owner(args)
    record, _ = current_round(top, session)
    path = decision_path(top, record, args.source)
    if args.command == 'release-spend':
        amount = lat_spend.release(path, args.reason)
        print(f'released {"an unknown amount" if amount is None else lat_spend.dollars(amount)} booked for {args.source}')
        return 0
    problems, _ = human_answer_problems(path)
    if problems:
        raise Refused('; '.join(problems))
    booked = lat_spend.book_user(path, force=True)
    if note := latest_note(path.read_text(encoding='utf-8')):
        print(f'備註：{note}')
    print(f'booked {args.source}' if booked else f'{args.source} is not a spend question or is already booked')
    return 0


def report_notice(identifier):
    if identifier is None:
        return '通知失敗'
    return f'無人可通知（{identifier}，未發訊息）' if isinstance(identifier, str) else f'#{identifier}'


def record_locked(args, top, session):
    # A correction may go to an ended round: the wrong record is usually found afterwards.
    record, round_number = current_round(top, session, active=args.kind != 'correction')
    if args.kind == 'correction':
        entry = correction_entry(args, top, session, record, round_number)
    elif args.kind == 'appearance-intake':
        entry = appearance_intake_entry(args, top, session)
    elif args.kind == 'preview-notice':
        if not (args.commit and args.outcome and (args.note or '').strip()):
            raise Refused('a preview-notice record needs --commit, --outcome and --note (the words '
                          'told to the user)')
        entry = dict(kind='preview-notice', commit=args.commit, outcome=args.outcome, note=args.note.strip())
    else:
        conditions = dict(self_reported=args.self_reported, clear_expected=args.clear_expected,
                          single_ticket=args.single_ticket, restores_stated=args.restores_stated,
                          no_existing_guard=args.no_existing_guard)
        missing = [f'--{key.replace("_", "-")}' for key, value in
                   dict(issue=args.issue, source=args.source, **conditions).items()
                   if not (value or '').strip()]
        if missing:
            raise Refused(f'a bug-intake record needs {", ".join(missing)}')
        entry = dict(kind='bug-intake', issue=args.issue, source=args.source, **conditions)
    path = append_record(top, session, round_number, entry)
    print(f'recorded {args.kind} → {path}')
    return 0


def appearance_intake_entry(args, top, session):
    """An appearance-only ticket started without confirmation, under the check as it is now."""
    missing = [flag for flag, value in (('--issue', args.issue), ('--source', args.source))
               if not (value or '').strip()]
    if missing:
        raise Refused(f'an appearance-intake record needs {", ".join(missing)}')
    result = evaluate('appearance', workspace=top, session=session)
    if result['verdict'] != 'allow':
        raise Refused(f'{verdict_line(result)}; ask the ticket confirmation question instead')
    return dict(kind='appearance-intake', issue=args.issue, source=args.source,
                basis=verdict_line(result))


def prepared_deploy(args, sid, mode, command):
    """The DeployPlan `do` may run now. Refuses what no answer waives: a commit or a checkout that is not
    the approved one, and a command that is not the site's."""
    layers, problems, top, _ = load_layers(args.workspace or Path.cwd())
    if top is None:
        raise Refused(f'{args.workspace or Path.cwd()} is not in a Git repository')
    if problems:
        raise Refused('; '.join(problems) + '; the command was not run')
    plan = deploy_plan(top, layers, round_ledger(top, sid), args.branch, args.commit, mode)
    if plan.problems:
        raise Refused('the command was not run: ' + '; '.join(f'{reason} → {fix}' for _, reason, fix in plan.problems))
    if why := scope_refusal(plan.runbook, plan.site, args):
        raise Refused(why)
    if plan.runbook:
        if not command:
            raise Refused(f'site `{plan.site}` deploys by its runbook ({plan.settings["runbook"]}): give its command '
                          'after `--`')
        if args.full and (narrow := [word for word in command if ONE_SERVICE.search(word)]):
            raise Refused(f'--full does not take a command limited to some services (--no-deps in `{narrow[0]}`); '
                          'run the full maintenance deploy, or say --partial')
    elif command and command not in ([plan.command], shlex.split(plan.command), ['bash', '-c', plan.command]):
        raise Refused(f'`{shlex.join(command)}` is not the command of site `{plan.site}`; leave out `--` and what '
                      f'follows, and `do` runs: {plan.command}')
    return plan


ONE_SERVICE = re.compile(r'(?<![\w-])--no-deps(?![\w-])')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')


def detach_at(folder, version):
    """Put a site's worktree at exactly `version`, detached, or refuse. An ignored file there that the
    commit tracks, a local setting say, is never overwritten."""
    done = subprocess.run(['git', '-C', str(folder), 'checkout', '--quiet', '--no-overwrite-ignore', '--detach', version],
                          capture_output=True, text=True, timeout=120)
    wrong = ([f'cannot check out {version[:12]} in {folder}: {" ".join(done.stderr.split())}'] if done.returncode
             else [reason for _, reason, _ in checkout_problems(folder, version)])
    if not wrong and git(folder, 'rev-parse', '--symbolic-full-name', 'HEAD') != 'HEAD':
        wrong = [f'{folder} is still on a branch']
    if wrong:
        raise Refused('; '.join(wrong) + '; the command was not run')


def run_deploy(plan, command, marker, full):
    """Run the site's command, or the runbook's, bound to the commit; its exit status, or 1 when the command
    ended 0 without the evidence that it deployed that commit."""
    version, problems = plan.version, []
    with tempfile.TemporaryDirectory(prefix='lat-release-') as folder:
        proof, images, builds = (Path(folder) / name for name in ('released', 'images.list', 'builds.list'))
        bound = dict(LAT_DEPLOY_COMMIT=version, LAT_RELEASE_COMMIT=version, LAT_RELEASE_PROOF=str(proof),
                     LAT_RELEASE_MODE=plan.mode,  # scripts/release.py takes a hotfix only when it is one
                     LAT_DEPLOY_IMAGES=str(images), LAT_DEPLOY_BUILDS=str(builds))
        status = run_marked(command if plan.runbook else ['bash', '-c', plan.command], marker, cwd=plan.folder,
                            extra=bound)
        if status:
            return status
        reported = evidence_rows(proof)
        proved = bool(reported) and {word for row in reported for word in row} == {version}
        if plan.runbook:
            problems += [reason for _, reason, _ in checkout_problems(plan.folder, version)]
            if full and reported and not proved:
                problems.append('LAT_RELEASE_PROOF names another commit')
            if full:  # The proof may stand in for the build record, never for the services switched.
                problems += image_problems(plan, evidence_rows(images),
                                           None if proved and not builds.exists() else evidence_rows(builds))
        else:
            if plan.settings.get('worktree') and (head := git(plan.folder, 'rev-parse', 'HEAD')) != version:
                problems.append(f'{plan.folder} was left at {str(head)[:12]}, so another commit was built')
            if plan.production and not proved:
                problems.append(f'it did not report {version[:12]} as deployed in the file LAT_RELEASE_PROOF names '
                                f'(reported: {", ".join(" ".join(row) for row in reported) or "nothing"})')
    if problems:
        print(f'lat-preauth: the command ended 0, but the deploy of {version[:12]} is recorded as failed: '
              + '; '.join(problems), file=sys.stderr)
    return 1 if problems else 0


def evidence_rows(path):
    try:
        return [line.split() for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]
    except FileNotFoundError:
        return []
    except (OSError, UnicodeDecodeError) as error:
        return [['unreadable', type(error).__name__]]


def image_problems(plan, images, builds):
    """Why the images a full runbook deploy started are not proved to be all built from the commit. `images`
    has the `service image image-ID` rows of an images.list, `builds` the `service image-ID commit` rows
    of the build record, None when LAT_RELEASE_PROOF answers for the build."""
    if not images:
        return ['nothing shows which images were started: write `<service> <image> <image ID>` lines to '
                'LAT_DEPLOY_IMAGES, and the build record, `<service> <image ID> <commit>` lines, to '
                'LAT_DEPLOY_BUILDS or the commit to LAT_RELEASE_PROOF']
    problems = [f'unreadable image line `{" ".join(row)}`' for row in images
                if len(row) != 3 or not IMAGE_ID.fullmatch(row[2])]
    needed = plan.settings.get('services')
    if not needed:
        problems.append(f'sites.{plan.site}.services does not list the services a full deploy switches')
    if problems:
        return problems
    started = {}
    for service, _, image in images:
        if started.setdefault(service, image) != image:
            problems.append(f'`{service}` is listed with two images')
    if missing := [service for service in needed if service not in started]:
        problems.append(f'not switched: {", ".join(missing)}')
    if builds is None:
        return problems
    built = {tuple(row) for row in builds}
    if stale := [service for service, image in started.items() if (service, image, plan.version) not in built]:
        problems.append(f'no build record of {plan.version[:12]} for the image of {", ".join(stale)}')
    return problems


def deploy_entry(args, plan=None, **extra):
    """(the deployed project's top, its deploy history entry): the action, the target the
    project layer sets now (for `deploy` the branch and the site), the full commit and the result."""
    workspace = Path(args.workspace or Path.cwd())
    top = git(workspace, 'rev-parse', '--show-toplevel')
    if not top:
        raise Refused(f'{workspace} is not in a Git repository; the deploy history names the '
                      'deployed commit, so a deploy is recorded only in one')
    top = Path(top)
    commit = resolve_version(top, args.commit)
    if not commit:
        raise Refused(f'commit `{args.commit}` is not in {top}')
    if plan:
        if plan.mode != 'normal':
            extra[plan.mode] = True
        return top, dict(action=DEPLOY, branch=args.branch, site=plan.site, url=plan.settings['url'], commit=commit,
                         partial=args.partial, **extra)
    target = deploy_target(action_settings(load_layers(top)[0], args.action))
    if args.partial:
        extra['partial'] = True
    return top, dict(action=args.action, target=target, commit=commit,
                     **extra)


def asks_about(path, action, branch, commit, site=None):
    """Whether the record's `- action:` line names this action, branch and commit, and for a deploy this
    site and the full commit."""
    try:
        found = read_decision_action(path)
        if action == DEPLOY and (not found or found[2] != commit or read_action_site(path) != site):
            return False
    except (OSError, UnicodeDecodeError):
        return False
    return bool(found) and found[0] == action and (
        short_branch(found[1]) if found[1] else found[1]) == branch and same_commit(
        found[2], commit)


def answered_after(path, moment):
    """Whether the record's latest answer heading (`## 答覆（r…，…，<time>）`) is at or after
    `moment`, an ISO time; False without a moment or a readable time."""
    try:
        since = datetime.fromisoformat(moment)
        headings = re.findall(r'^## 答覆（[^）\n]*，([0-9T:+.Z-]+)）', path.read_text(encoding='utf-8'), re.M)
        # A heading in whole seconds cannot tell the order within one: compare it at that precision.
        # The yes still has to be to a card that showed every reason.
        return any(datetime.fromisoformat(found) >= (since if '.' in found else since.replace(microsecond=0))
                   for found in headings)
    except (TypeError, ValueError, OSError):
        return False


def require_human_answer(top, record, question):
    """Refuse unless `question` is in this controller's decisions directory, answered or
    approved, with an answer section that has a `- 來源：` line."""
    problems, _ = human_answer_problems(decision_path(top, record, question))
    if problems:
        raise Refused('; '.join(problems))


def same_commit(recorded, given):
    """Whether two commit names agree: one starts with the other, both at least 7 characters."""
    if not isinstance(recorded, str) or not isinstance(given, str):
        return False
    shorter, longer = sorted((recorded.lower(), given.lower()), key=len)
    return len(shorter) >= SHORTEST_COMMIT and longer.startswith(shorter)


def corrects(correction, entry):
    """Whether a correction record names `entry`: same commit, and same action when it names
    one."""
    return (entry.get('kind') != 'correction'
            and same_commit(entry.get('commit'), correction.get('commit'))
            and correction.get('action') in (None, entry.get('action')))


def correction_entry(args, top, session, record, round_number):
    """A note on an earlier record of the round; the record itself is never rewritten."""
    note = (args.note or '').strip()
    missing = [flag for flag, value in (('--commit', args.commit), ('--note', note))
               if not value]
    if missing:
        raise Refused(f'a correction needs {", ".join(missing)}')
    if len(args.commit) < SHORTEST_COMMIT:
        raise Refused(f'--commit needs at least {SHORTEST_COMMIT} characters')
    entry = dict(kind='correction', commit=args.commit, note=note)
    if args.action:
        entry['action'] = args.action
    if args.question:
        require_human_answer(top, record, args.question)
        entry['question'] = args.question
    path = records_path(top, session, round_number)
    if not any(corrects(entry, old) for old in read_records(path)):
        what = f'{args.action} record' if args.action else 'record'
        raise Refused(f'round {round_number} of session {session} has no {what} of commit '
                      f'{args.commit} ({path})')
    return entry


def report_line(entry):
    kind = entry.get('kind')
    if kind == 'auto':
        head = ' '.join(str(part) for part in (entry.get('action'), entry.get('target'),
                                               entry.get('commit')) if part)
        if 'action_repo' in entry:
            head += f'（動作在 {entry["action_repo"]}）'
        notices = (f'；通知 {report_notice(entry["notice_before"])} → '
                   f'{report_notice(entry["notice_after"])}'
                   if 'notice_before' in entry else '')
        return f'- {head}：{entry.get("result")}；依據：{entry.get("basis")}{notices}'
    if kind in ('manual', 'advisor'):
        head = ' '.join(str(part) for part in (entry.get('action'), entry.get('target'),
                                               entry.get('commit')) if part)
        where = f'（動作在 {entry["action_repo"]}）' if 'action_repo' in entry else ''
        notes = f'；備註：{"; ".join(entry["notes"])}' if entry.get('notes') else ''
        return (f'- {head}{where}：{entry.get("result")}；'
                f'{"人工核准" if kind == "manual" else "參謀代決"}，待決 {entry.get("question")}{notes}')
    if kind == 'bug-intake':
        # Records written before this condition existed have no such field.
        guard = (f'；查過沒有既有保護：{entry["no_existing_guard"]}'
                 if 'no_existing_guard' in entry else '')
        return (f'- {entry.get("issue")}；原訊息：{entry.get("source")}；本人回報：'
                f'{entry.get("self_reported")}；哪裡錯與應該怎樣：{entry.get("clear_expected")}；'
                f'一張票做得完：{entry.get("single_ticket")}；回到使用者說的樣子：'
                f'{entry.get("restores_stated")}{guard}')
    if kind == 'preview-notice':
        return (f'- {entry.get("commit")}：{NOTICE_OUTCOMES.get(entry.get("outcome"), entry.get("outcome"))}'
                f'（{entry.get("at")}）：{entry.get("note")}')
    if kind == 'appearance-intake':
        return f'- {entry.get("issue")}；原訊息：{entry.get("source")}；外觀修改：{entry.get("basis")}'
    if 'unreadable' in entry:
        return f'- 看板紀錄 {entry["unreadable"]} 讀不懂，可能漏列一筆'
    if kind == 'board':
        changes = '、'.join(change_text(change) for change in entry.get('changes', []))
        return f'- 看板 {entry.get("layer")}：{changes}（來源 board，{entry.get("at")}）→ {entry.get("file")}'
    return f'- {entry.get("grant")}（source {entry.get("source")}）→ {entry.get("file")}'


DO_ERRORS = (OSError, ValueError, subprocess.SubprocessError)
def run_marked(command, marker, cwd=None, extra=None):
    """Run the command with the `do` marker in its environment; its exit status, 127 when it
    cannot start."""
    try:
        return subprocess.run(command, env=dict(os.environ, **{DO_MARKER: json.dumps(marker)}, **(extra or {})),
                              cwd=cwd).returncode
    except OSError as error:
        print(f'lat-preauth: could not run {command[0]}: {error}', file=sys.stderr)
        return 127


def exit_status(status):
    return 0 if status == 0 else (status if status > 0 else 1)


def standing_refusal(action):
    return Refused(f'{action} is a standing permission to cite (check --action {action}), not '
                   'an executable action')


def merge_branch_refusal(workspace, branch):
    """The refusal when the checkout the merge runs in (--workspace, else the current folder;
    do runs the command there) is not on the target branch: a merge lands on whatever branch
    is checked out (#938)."""
    where = Path(workspace or Path.cwd())
    if not git(where, 'rev-parse', '--show-toplevel'):
        return None  # The check itself refuses a merge outside Git.
    current = git(where, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    if current == branch:
        return None
    now = f'on branch `{current}`' if current else 'at a detached HEAD'
    return Refused(f'merge targets `{branch}`, but {where} is {now}, so the command was not run. '
                   f'Check out `{branch}` there (or merge in a worktree on `{branch}`), then run '
                   'do again')


def record_release(args, top, sid, question_path):
    """Before a release push the check let through: write the approval the pre-push gate reads.
    Needs the user's own yes on `question_path` (checked by the caller) and, for a hotfix, a
    passing independent final review of the commit."""
    where = repo_top(args.workspace)
    gate, flow, remote = release_flow(where, args.commit)
    if not flow or args.branch != flow['production']:
        return
    route = gate.production_route(where, flow, args.commit, remote)[0]
    if route == 'refused':
        return
    # Before the earlier approval counts: a finding recorded since then still holds a hotfix.
    if route == 'hotfix' and (lacking := hotfix_review_problems(where, args.commit, round_ledger(top, sid))):
        raise Refused(f'a hotfix needs a passing independent final review of {args.commit[:12]} on '
                      'the work ledger before it is approved; the user\'s answer does not waive it: '
                      + '; '.join(reason for _, reason, _ in lacking))
    if gate.release_approved(where, args.commit, args.branch, user_objection):
        return
    if not question_path or settled_by_advisors(question_path):
        raise Refused(f'a push to `{args.branch}` needs the user\'s own answer: ask and use --question')
    append_result(gate.release_approvals_path(where),
                  dict(commit=args.commit, branch=args.branch, question=args.question,
                       record=str(question_path.resolve()), session=sid))


def production_tip(args):
    """(stages, the remote production branch's commit or None) just before `do` pushes to that branch, or
    the reason why it is not known; None for a push elsewhere. A push may not fail over this."""
    try:
        where = repo_top(args.workspace)
        stages = site_stages(where, load_layers(where)[0])
        if args.branch != stages[-1]:
            return None
        return stages, exact_remote_tip(where, load_suite_gate().default_remote(where), args.branch)
    except (*DO_ERRORS, RuntimeError) as error:
        return str(error)


def release_site_locks(args, before):
    """After a push `do` ran: unlock the shared sites whose locked commit it shipped. `before` is
    production_tip from before the command. A command that ends 0 proves nothing (a dry run does too):
    the remote branch must have got args.commit since. Returns the sites; the push stands whatever goes
    wrong here."""
    import lat_site_locks as site_locks
    released, left = [], []
    try:
        where = repo_top(args.workspace)
        lat = shared_lat_dir(where)
        if before is None or not site_locks.SiteLocks(lat).path.exists():
            return []
        if isinstance(before, str):
            raise ValueError(f'the state before the push is not known: {before}')
        stages, old = before
        tip = exact_remote_tip(where, load_suite_gate().default_remote(where), args.branch)
        if (not tip or tip == old or not is_ancestor(where, args.commit, tip)
                or old and is_ancestor(where, args.commit, old)):
            raise ValueError(f'this command did not bring {args.commit[:12]} to `{args.branch}` on the remote')
        released, left = site_locks.SiteLocks(lat, stages).release_shipped(
            lambda locked: is_ancestor(where, locked, tip), f'the push to {args.branch}')
    except (*DO_ERRORS, RuntimeError) as error:
        left = [str(error)]
    for entry in released:
        print(f'unlocked site {entry["site"]}: {args.branch} on the remote has {entry["commit"][:12]}')
    if left:
        print(f'lat-preauth: the command ended 0, but site locks were left as they are: {"; ".join(left)}',
              file=sys.stderr)
    return [entry['site'] for entry in released]


def cmd_do(args):
    with ExitStack() as held:
        return do_action(args, held)


def do_action(args, held):
    """`held` keeps the site of a deploy from its last check until the deploy history has it."""
    top, sid = round_owner(args)
    command = args.run[1:] if args.run[:1] == ['--'] else args.run
    action = args.action
    args.branch = short_branch(args.branch) if args.branch else args.branch
    if args.kind:
        if command or args.partial:
            raise Refused('intake and correction entries cannot execute commands or use --partial')
        with locked(session_lock(top, sid)):
            return record_locked(args, top, sid)
    if action in STANDING_ACTIONS:
        raise standing_refusal(action)
    mode = asked_mode(args)
    if why := superseded_refusal(load_layers(args.workspace or Path.cwd())[0], action):
        raise Refused(why)
    if action not in NEEDS_GIT or not args.commit or not (command or action == DEPLOY):
        raise Refused('give an executable --action, --commit and the command after `--`')
    if refusal := conflict_refusal(args.workspace, sid):
        raise refusal
    if bool(args.branch) != (action in SWITCHES):
        raise Refused('--branch is required only for merge, push and deploy')
    if args.partial and action not in (*DEPLOY_ACTIONS, DEPLOY):
        raise Refused('--partial is for deploys')
    if action == 'install-host' and args.question:
        raise Refused('install-host requires an allow verdict and notices; drop --question')
    if args.to and (action in BRANCH_ACTIONS or args.question):
        raise Refused(f'{action} sends no notices in this mode; drop --to')
    repo = action_repo(args)
    record, number = current_round(top, sid)
    if repo or args.question:
        round_ledger(top, sid)  # Also guard manual and cross-project execution.
    # deploy-test may run in a named worktree; HEAD then means that worktree's.
    worktree = None
    if action == 'deploy-test':
        worktree = named_worktree(load_layers(args.workspace or Path.cwd())[0], repo_top(args.workspace))
    if action != 'merge':
        args.commit = resolve_version(worktree if worktree and worktree.is_dir() else repo_top(args.workspace),
                                      args.commit)
        if not args.commit:
            raise Refused('unknown commit in the action repository')

    if action == 'merge' and (refusal := merge_branch_refusal(args.workspace, args.branch)):
        raise refusal

    plan = prepared_deploy(args, sid, mode, command) if action == DEPLOY else None
    site = plan and plan.site

    def check(attempt=False):
        return evaluate(action, branch=args.branch, commit=args.commit,
                        workspace=args.workspace, session=sid, attempt=attempt,
                        controller=args.controller_workspace, mode=mode)

    import lat_preauth_always as standing
    asked_always = None
    result = check(attempt=True)
    entry = dict(action=action, target=' '.join(filter(None, (args.branch, site))) or None, commit=args.commit)
    target = ' '.join(filter(None, (action, args.branch, site, args.commit)))
    where = dict(workspace=args.workspace, controller=args.controller_workspace, sid=sid)

    def again():
        return ask_again(target, **where)

    def declare():
        return declare_command(action, args.branch, args.commit, args.workspace)

    if args.question:
        path = decision_path(top, record, args.question)
        offer = read_offer(path)
        try:
            named = read_decision_action(path)
        except (OSError, UnicodeDecodeError):
            named = None
        given = resolve_version(repo_top(args.workspace), args.commit) or args.commit
        if (offer or named) and not asks_about(path, action, args.branch, given, site):
            asked = ' '.join(filter(None, named or ()))
            if action == DEPLOY and named:
                asked = ' '.join(filter(None, (*named[:2], read_action_site(path), named[2])))
            raise Refused(f'{args.question} asks about `{asked}`, not `{target}`, so its answer does not cover '
                          f'this. Ask again with {again()}')
    if args.question and any(result['reason_fixes']) and not (answered_after(
            path, result.get('escalated_at'))
            and asks_about(path, action, args.branch, given, site)) and not (
            # A card `ask --action` made lists every reason, and what two votes may settle needs no
            # escalation first, whoever said yes. The checks below still hold it to that card.
            offer and card_may_waive(result, repo_top(args.workspace), args.branch, given)):
        # Before escalation the user saw only the reasons that need them, so an answer waives
        # the agent's part only when it came after the escalation showed every reason.
        raise Refused(f'{action} still has reasons the agent must fix before the approved '
                      f'command runs: {verdict_line(result)}. An answer waives them only after '
                      'the user was shown every reason. If no agent can fix one (a row wrongly marked '
                      '--tiny is fixed with `lat.py ledger leave-tiny ROW --reason WHY`), or the user '
                      f'already agreed to an exception, run {declare()}, ask again with {again()} and '
                      'run this command with that question. ' + ' '.join(check_lines(result)))
    if args.question:
        if not offer:  # without the yes option the tool cannot tell a yes from a no
            require_human_answer(top, record, args.question)
            raise Refused(f'{args.question} was made before questions listed the reasons and named the option '
                          f'that means yes, so it approves nothing. Ask again with {again()}')
        if (unseen := [reason for reason in result['reasons']
                                 if set(reason_keys(reason)) - offer['reasons']]):
            raise Refused(f'these reasons were not shown on {args.question}: {"; ".join(unseen)}. Ask again '
                          f'with {again()}')
        by_advisors = settled_by_advisors(path)
        if by_advisors:
            require_advisor_yes(path, offer, advisor_blocker(target, args.workspace or Path.cwd(), sid,
                                                             path.parent, args.controller_workspace))
        else:
            require_human_answer(top, record, args.question)
            note, asked_always = require_yes(path, offer), standing.said(path, offer)
            if asked_always:
                written = latest_note(path.read_text(encoding='utf-8'))
                if standing.only_phrase(written):
                    written = ''
                if asked_always == 'phrase':  # The tool carries those words out; only another 備註 is left to read.
                    note = written
                if written and remark_problem(written, offer['letter'], path.read_text(encoding='utf-8')):
                    raise Refused(f'{args.question} was answered with a standing yes and the 備註「{written}」, which '
                                  f'may limit it, so nothing was written or run. Ask again with {again()}')
                why = standing.refusal(path, offer, action, args.branch, args.workspace or Path.cwd())
                if why:
                    asked_always = None
                    entry['notes'] = [f'未寫入以後都自動同意：{why}']
                    print(f'This yes covers only this time; tell the user: {why}')
            if note:
                if not args.note_read:
                    raise Refused(f'{args.question} was answered yes with a note: 「{note}」. It may set a '
                                  "condition. Meet it, then run the same command with --note-read '<how the "
                                  "note was met>'")
                entry.update(note=note, note_read=args.note_read)
        if objection := user_objection(path.parent, repo_top(args.workspace), action, args.branch, given, site):
            raise Refused(f'{args.question} no longer approves this: {objection}. Ask again with {again()}')
        entry.update(kind='advisor' if by_advisors else 'manual', question=args.question)
    elif result['verdict'] == 'allow':
        entry.update(kind='auto', basis=verdict_line(result))
    elif result['verdict'] == 'fix':
        raise Refused(f'check sent {action} back to the agent, so the command was not run: '
                      f'{verdict_line(result)}. Fix each reason, then check again; do not ask '
                      'the user. ' + ('' if action == 'install-host' else f'If no agent can fix one, run {declare()}. ')
                      + ' '.join(check_lines(result)))
    elif result['verdict'] == 'escalate':
        way = INSTALL_HOST_WAY if action == 'install-host' else (
            f'Get it fixed, or ask the user and add --question <ID> after their answer; ask with {again()}.')
        raise Refused(f'{action} was not run: {verdict_line(result)}. {way} ' + ' '.join(check_lines(result)))
    else:
        step = ('Resolve the install conditions first' if action == 'install-host'
                else f'After human approval add --question <ID>; ask with {again()}')
        if any(result['reason_fixes']) and action != 'install-host':
            step += f'. If no agent can fix an agent reason, first run {declare()}'
        raise Refused(f'check did not allow {action}, so the command was not run: '
                      f'{verdict_line(result)}. {step}. ' + ' '.join(check_lines(result)))
    if args.question and result.get('notes'):
        entry['notes'] = [*entry.get('notes', []), *result['notes']]  # an allowed action's basis names them
    if action == 'push':
        record_release(args, top, sid, path if args.question else None)
    if repo:
        entry['action_repo'] = str(repo)
    deploy = None
    if action in (*DEPLOY_ACTIONS, DEPLOY):
        approval = (dict(approval=entry['kind'], question=args.question) if args.question
                    else dict(approval='preauth'))
        if worktree or plan and plan.settings.get('worktree'):
            approval['worktree'] = str(worktree or plan.folder)
        deploy = deploy_entry(args, plan, **approval)
    notices = action in MAIN_CHECKOUT_ACTIONS and not args.question
    if notices:
        entry['notice_before'] = notify(args, f'開始 {action}（{args.commit}）')
        # A notification can take minutes. Never act on a stale approval or deploy target.
        if repo:
            round_ledger(top, sid)
        if current_round(top, sid)[1] != number or (deploy and deploy_entry(args, plan, **approval) != deploy):
            raise Refused('round or deploy target changed during notification; check again')
        latest = check()
        if latest['verdict'] != 'allow':
            raise Refused(verdict_line(latest))
        entry['basis'] = verdict_line(latest)
        entry['started'] = current_time().isoformat()
    if action == 'merge' and (refusal := merge_branch_refusal(args.workspace, args.branch)):
        raise refusal  # Another controller may have switched branches while the check ran.
    if refusal := conflict_refusal(args.workspace, sid):
        raise refusal  # Nor may an answer or a wait let settings that changed meanwhile through.
    failures = []
    # A merge runs where its branch was checked: --workspace, else the current folder.
    with tempfile.TemporaryDirectory(prefix='lat-release-') as folder:
        # With the source switch on the command is bound to the approved commit: it gets the
        # commit, and succeeds only when the tool that built or installed it reports it back.
        # So is an install-host that could take back a hotfix, and it starts in the checkout that was
        # checked: started elsewhere, the installer would install the skills found there.
        bound, proof = {}, Path(folder) / 'released'
        project = repo_top(args.workspace)
        guarded = action == 'install-host' and past_main(project, load_layers(project)[0], args.commit)
        if guarded or action in SOURCE_ACTIONS and release_source(project):
            bound = dict(LAT_RELEASE_COMMIT=args.commit, LAT_RELEASE_PROOF=str(proof))
            if action == 'deploy-prod':
                bound['LAT_DEPLOY_COMMIT'] = args.commit
        if worktree:
            # No answer waives this: the command runs only in the tree that was checked, unchanged.
            # The action's project, which another controller's `top` is not.
            project = repo_top(args.workspace)
            layers = load_layers(args.workspace or Path.cwd())[0]
            found = integration_branch(round_ledger(project, sid), layers)
            named = action_settings(layers, 'deploy-test').get('worktree')
            folder, problems = (worktree_problems(project, named[0], found and found[0])
                                if named else (None, []))
            if folder != worktree or git(worktree, 'rev-parse', 'HEAD') != args.commit:
                problems.append(('condition', f'deploy-test no longer deploys {args.commit[:12]} from {worktree}'))
            if problems:
                raise Refused('; '.join(problem[1] for problem in problems) + '; the command was not run')
        if plan:
            import lat_site_locks as site_locks
            locks = site_locks.SiteLocks(shared_lat_dir(repo_top(args.workspace)), plan.stages)
            by = record.get('agent') or sid
            held.enter_context(locks.execution(plan.site, f'the deploy of {args.branch} {plan.version[:12]} by {by}'))
            # Again, as the notices take time and no answer waives this: the same command, commit and tree.
            if prepared_deploy(args, sid, mode, command) != plan:
                raise Refused('the deploy settings or the branch changed meanwhile; the command was not run, check again')
            if plan.settings.get('worktree') and not plan.runbook:
                # Before the command: whatever it builds from the folder is the approved commit.
                detach_at(plan.folder, plan.version)
        if asked_always:
            # Before the action: a write that fails stops it, a failed action does not take it back.
            line = standing.grant(path, offer['scope'], args.workspace or Path.cwd(), top, sid, number)
            print(f'granted {line}' if line else 'no new standing yes: it is in force already, or the user '
                  'closed it on the board after this answer')
        marker = dict(action=action, branch=args.branch, commit=args.commit, words=command)
        before = production_tip(args) if action == 'push' else None
        if plan and plan.locks:
            begun = locks.begin(plan.site, args.branch, plan.version, by)
            try:
                status = run_deploy(plan, command, marker, args.full)
            except Exception as error:  # The lock comes back; the error is reported as without one.
                locks.fail(begun, f'{type(error).__name__}: {error}')
                raise
            try:
                if status:
                    locks.fail(begun, f'the deploy of {plan.version[:12]} failed (exit {status})')
                else:
                    locks.succeed(begun)
            except DO_ERRORS as error:
                failures.append(f'site lock of {plan.site}: {error}; the site stays protected as `deploying`')
        else:
            status = run_deploy(plan, command, marker, args.full) if plan else run_marked(
                command, marker, cwd=args.workspace if action == 'merge' else project if guarded else worktree,
                extra=bound)
        if bound and status == 0:
            reported = proof.read_text().split() if proof.exists() else []
            if not reported or set(reported) != {args.commit}:
                print(f'lat-preauth: the command ended 0 but did not report {args.commit[:12]} as '
                      f'built or installed (reported: {", ".join(reported) or "nothing"}), so it is '
                      'recorded as failed. The command that builds or installs writes that commit to '
                      'the file in LAT_RELEASE_PROOF (scripts/release.py, board/scripts/deploy.sh '
                      'and scripts/install-skills.py do)', file=sys.stderr)
                status = 1
    entry['result'] = 'succeeded' if status == 0 else 'failed'
    if action == 'push' and status == 0 and (unlocked := release_site_locks(args, before)):
        entry['unlocked_sites'] = unlocked
    # Deployment history is the next check's safety input, independent of HCOM or round state.
    if deploy:
        history = deploy_history_path(deploy[0])
        try:
            with locked(history.with_name(f'.{history.name}.lock')):
                append_result(history, dict(deploy[1], result=entry['result']))
        except DO_ERRORS as error:
            failures.append(f'deploy history {history}: {error}')
        held.close()  # Notices can take minutes; the next deploy need not wait for them.
    if notices:
        try:
            entry['notice_after'] = notify(args, f'{action}：{entry["result"]}（{args.commit}）')
        except DO_ERRORS as error:
            entry['notice_after'] = None
            failures.append(f'after-notice: {error}')
    try:
        with locked(session_lock(top, sid)):
            path = append_record(top, sid, number, entry)
            print(f'recorded {entry["kind"]} → {path}')
    except DO_ERRORS as error:
        failures.append(f'round record: {error}')
    if failures:
        print(f'the command ran and {entry["result"]}. Check report and deploy history before '
              f'retrying: {"; ".join(failures)}', file=sys.stderr)
        return 2
    return exit_status(status)


def read_records(path):
    """The records in one round's log, oldest first; a missing log has none."""
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return []
    entries = []
    for number, line in enumerate(lines, 1):
        try:
            entries.append(json.loads(line))
        except ValueError:
            raise Refused(f'{path} line {number} is not JSON') from None
    return entries


def corrected_line(entry, corrections):
    """The report line, with the note of every correction that names the record."""
    line = report_line(entry)
    for correction in corrections:
        if corrects(correction, entry):
            question = (f'；待決 {correction["question"]}' if correction.get('question')
                        else '')
            line += f'（已更正：{correction.get("note")}{question}，{correction.get("at")}）'
    return line


def cmd_report(args):
    top, session = round_owner(args)
    record, round_number = current_round(top, session, active=False)
    print('\n'.join(report_lines(top, session, record, round_number)))
    return 0


def report_lines(top, session, record, round_number):
    entries = read_records(records_path(top, session, round_number))
    corrections = [entry for entry in entries if entry.get('kind') == 'correction']
    entries += board_writes_since(top, record)
    out = [f'預先授權紀錄（session {session} 第 {round_number} 輪）']
    for kinds, title in REPORT_GROUPS:
        out += ['', f'### {title}']
        out += [corrected_line(entry, corrections) for entry in entries
                if entry.get('kind') in kinds] or ['- 無']
    return out


def board_writes_path():
    """The log of board writes, in the board's state folder because it spans projects."""
    state = os.environ.get('LAT_BOARD_STATE_DIR') or Path(
        os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'lat/board'
    return Path(state) / BOARD_WRITES


def board_writes_since(top, record):
    """Board writes to this project's and the global file since the round in `record` began; all
    of them when the record does not say when it began."""
    path = board_writes_path()
    files = (str(shared_lat_dir(top) / 'preauth.toml'), str(global_path()))
    since = parse_time(str(record.get('started_at_utc', '')))
    found = []
    try:
        lines = path.read_bytes().decode('utf-8', errors='replace').splitlines()
    except FileNotFoundError:
        return found
    for number, line in enumerate(lines, 1):
        try:
            entry = json.loads(line)
            moment = parse_time(entry['at'])
            if moment is None or not all({'section', 'key', 'value'} <= change.keys()
                                         for change in entry['changes']):
                raise ValueError('not a board write record')
        except (ValueError, KeyError, TypeError, AttributeError):
            # The log spans projects: one bad line must not take every project's report with it.
            found.append(dict(kind='board', unreadable=f'{path} 第 {number} 行'))
            continue
        if entry.get('file') in files and (since is None or moment >= since):
            found.append(entry)
    return found


def change_text(change):
    head = f'[{change["section"]}] {change["key"]}'
    if change['key'] == 'always' and 'closed' in change:
        return f'{head} 關閉 {"、".join(change["closed"])}'
    return f'{head} 移除' if change['value'] is None else f'{head} = {toml_value(change["value"])}'


def repo_top(workspace):
    top = git(Path(workspace or Path.cwd()), 'rev-parse', '--show-toplevel')
    if not top:
        raise Refused(f'{workspace or Path.cwd()} is not in a Git work tree')
    return Path(top)


def write_holds(top, holds, original):
    write_text_atomic(holds_path(top), json.dumps({'holds': holds}, ensure_ascii=False,
                                                  indent=2) + '\n', expected=original)


def cmd_hold(args):
    top = repo_top(args.workspace)
    if args.hold_command == 'list':
        holds = read_holds(top)
        if args.json:
            print(json.dumps(holds, ensure_ascii=False, indent=2))
            return 0
        for hold in holds:
            line = (f'{hold["commit"][:12]} held (decision {hold.get("decision")}, by '
                    f'{hold.get("by")}, {hold.get("at")})')
            released = hold.get('released')
            if released:
                line += (f'; released (decision {released.get("decision")}, by '
                         f'{released.get("by")}, {released.get("at")})')
            print(line)
        print(f'{len(holds)} hold(s) in {holds_path(top)}' if holds else 'no holds')
        return 0
    if not DECISION_ID.fullmatch(args.decision):
        raise Refused(f'invalid decision record ID `{args.decision}`')
    if not args.by.strip():
        raise Refused('--by needs the name of who registers it')
    commits = []
    for ref in args.commit:
        sha = resolve_version(top, ref)
        if sha is None:
            raise Refused(f'unknown commit `{ref}`')
        if sha not in commits:  # two names of one commit are one hold
            commits.append(sha)
    path = holds_path(top)
    with locked(path.with_name(f'.{path.name}.lock')):
        try:
            original = path.read_bytes()
        except FileNotFoundError:
            original = None
        holds = read_holds(top)
        active = {hold['commit']: hold for hold in holds if hold['released'] is None}
        now = datetime.now(timezone.utc).isoformat(timespec='seconds')
        if args.hold_command == 'add':
            again = [sha[:12] for sha in commits if sha in active]
            if again:
                raise Refused(f'already held: {", ".join(again)}')
            holds += [dict(commit=sha, decision=args.decision, by=args.by, at=now, released=None)
                      for sha in commits]
        else:
            release_problems(top, args, commits, active)
            for sha in commits:
                active[sha]['released'] = dict(decision=args.decision, by=args.by, at=now)
        write_holds(top, holds, original)
    verb = 'held' if args.hold_command == 'add' else 'released'
    print(f'{verb} {", ".join(sha[:12] for sha in commits)} (decision {args.decision}) → {path}')
    return 0


def release_problems(top, args, commits, active):
    """Refuse a release unless every commit is held and the decision cited is another one,
    holding a human answer."""
    loose = [sha[:12] for sha in commits if sha not in active]
    if loose:
        raise Refused(f'not held: {", ".join(loose)}')
    own = [sha[:12] for sha in commits if active[sha].get('decision') == args.decision]
    if own:
        raise Refused(f'{args.decision} is the decision that placed the hold on '
                      f'{", ".join(own)}; cite the human answer that lets them go')
    problems, _ = human_answer_problems(decision_path(top, {}, args.decision))
    if problems:
        raise Refused('; '.join(problems))


def active_controller(top):
    for key in SESSION_ENVS:
        sid = os.environ.get(key)
        if sid and DECISION_ID.fullmatch(sid) and any(
                r.get("status") == "active" for r in session_records(top, sid)):
            return sid


def do_command(remote, local_ref, local, remote_ref):
    """The `do` command a controller should have used for one pushed branch."""
    branch = remote_ref.removeprefix('refs/heads/')
    spec = branch if local_ref == f'refs/heads/{branch}' else f'{local[:12]}:{remote_ref}'
    return (f'uv run --no-project python {Path(__file__).with_name("lat.py").resolve()} preauth do --action push --branch '
            f'{branch} --commit {local[:12]} [--question <decision ID>] -- git push {remote} '
            f'{spec}')


def unchecked_commits(top, local, marker):
    """Commits `local` brings that no remote has and that the `do` push marker did not check."""
    checked = [marker['commit']] if marker.get('action') == 'push' and isinstance(
        marker.get('commit'), str) and FULL_SHA.fullmatch(marker['commit']) else []
    listed = git(top, 'rev-list', local, '--not', '--remotes', *checked)
    if listed is None:
        raise ValueError(f'cannot list the commits {local[:12]} brings')
    return listed.split()


def controller_push_problems(top, refs, remote):
    """Why an active controller of this repo may not make this push. A branch update needs
    `do --action push` for the same branch and commit. A deletion, and any other ref such as a
    tag, passes when it brings no commit that no remote has and `do` did not check."""
    session = active_controller(top)
    if session is None:
        return []
    try:
        marker = json.loads(os.environ.get(DO_MARKER) or 'null')
    except ValueError:
        marker = None
    marker = marker if isinstance(marker, dict) else {}
    if marker.get('action') in MAIN_CHECKOUT_ACTIONS:
        return []  # a deploy or install `do` already checked
    problems = []
    for local_ref, local, remote_ref, _ in refs:
        if ZERO_SHA.fullmatch(local):
            continue  # a deletion sends no commit
        head = f'session {session} is an active LAT controller of this repo'
        if not remote_ref.startswith('refs/heads/'):
            tag = remote_ref.removeprefix('refs/tags/')
            named = marker.get('action') == 'push' and any(
                word in (tag, remote_ref) or word.endswith((':' + tag, ':' + remote_ref))
                for word in marker.get('words') or [])
            if remote_ref.startswith('refs/tags/') and not named:
                # `--tags` sends every local tag, approved or not (retro B16: dev tags published).
                problems.append(
                    f'{head} and tag `{tag}` is not named in a `do --action push` command. Push each '
                    f'tag by name: `preauth do --action push --branch <branch> --commit <commit> '
                    f'[--question <decision ID>] -- git push {remote} <branch> {tag}`')
                continue
            unchecked = unchecked_commits(top, local, marker)
            if unchecked:
                problems.append(
                    f'{head} and {remote_ref} brings {len(unchecked)} commit(s) no remote has '
                    f'(newest {unchecked[0][:12]}); push the branch holding them with `do '
                    f'--action push` first, or name that branch and commit in the same `do`')
            continue
        if marker.get('action') == 'push' and remote_ref == f'refs/heads/{marker.get("branch")}' \
                and local == marker.get('commit'):
            continue
        if marker.get('action') == 'push':
            why = (f'`do` checked push {marker.get("branch")} {str(marker.get("commit"))[:12]}, '
                   f'but this pushes {local[:12]} to {remote_ref}')
        elif marker.get('action') == 'merge':
            why = '`do --action merge` does not cover a push'
        else:
            why = 'it was not started by `do`'
        problems.append(f'{head} and {why}; push with: '
                        f'{do_command(remote, local_ref, local, remote_ref)}')
    return problems


def cmd_pre_push(args):
    """Git pre-push: refuse a push by an active controller of this repo that `do` did not
    start, and one whose pushed ref brings a held commit the remote ref lacks."""
    refs = [parts for parts in (line.split() for line in sys.stdin.read().splitlines())
            if len(parts) == 4]
    top = git(Path.cwd(), 'rev-parse', '--show-toplevel')
    if not top:
        return 0
    top = Path(top)
    try:
        found = controller_push_problems(top, refs, args.remote)
    except Exception as error:  # noqa: BLE001 - this check fails open; the held check does not
        print(f'lat-preauth pre-push: warning: could not tell whether an active LAT controller '
              f'is pushing, so that check was skipped: {type(error).__name__}: {error}',
              file=sys.stderr)
        found = []
    for reason in found:
        print(f'lat-preauth pre-push: push refused ({args.remote}): {reason}', file=sys.stderr)
    held = []
    if holds_path(top).exists():
        for _, local, _, old in refs:
            if ZERO_SHA.fullmatch(local):
                continue
            known = not ZERO_SHA.fullmatch(old) and resolve_version(top, old)
            held += held_problems(top, lambda commit: contains_strictly(top, commit, local) and not (
                known and contains_strictly(top, commit, old)))
    if held:
        print(f'lat-preauth pre-push: push refused ({args.remote}): ' +
              '; '.join(reason for _, reason in held) +
              '. Release with `lat.py preauth hold release`.', file=sys.stderr)
    return 1 if found or held else 0


def delivery_check(record):
    workspace = Path(record['workspace'])
    top = git(workspace, 'rev-parse', '--show-toplevel')
    sid = record['session_id']
    report = report_lines(workspace, sid, record, record.get('round', 1))
    if not top:
        return ['推送檢查：非 Git 專案', *report]
    # Settings that disagree are what the check then reports, whichever branch it is asked about.
    branch = next(iter(integration_claims(round_ledger(Path(top), sid), load_layers(workspace)[0])), None)
    name = branch[0] if branch else git(workspace, 'branch', '--show-current')
    check = evaluate('push', branch=name, workspace=workspace, session=sid)
    return ['推送檢查：' + verdict_line(check), *report]


def recheck(path, workspace, sid, sent):
    try:
        exempt = re.search(r'^- advisor: exempt preauth-ask\b', Path(path).read_text(), re.M)
        found = read_decision_action(path)
        if not found:
            return (f'{Path(path).stem} 沒有 `- action:` 行' if exempt else None), None
        action, branch, commit = found
        if action in BRANCH_ACTIONS and not branch:
            return f'- action: {action} <分支> [版本]', None
        if action == DEPLOY and not commit:
            return f'- action: {DEPLOY} <分支> <站點> <完整提交>', None
        elsewhere = re.search(r'^- action-workspace: (.+)$', Path(path).read_text().split('\n## ', 1)[0], re.M)
        result = evaluate(action, branch=branch, commit=commit,
                          workspace=elsewhere[1] if elsewhere else workspace, session=sid,
                          controller=workspace if elsewhere else None,
                          site=read_action_site(path) if action == DEPLOY else None)
    except DO_ERRORS as error:
        return None, f'LAT 預先授權重查失敗：{error}'
    detail = f'{Path(path).stem}（{verdict_line(result)}）'
    # `ask --action` already put a merge that only lacks records to the advisors.
    if result['verdict'] == 'fix' and not (read_offer(Path(path)) and records_only(
            result, Path(elsewhere[1]) if elsewhere else workspace, short_branch(branch), commit, user=True)):
        return (f'{detail} 的原因都是 Agent 可修，退回負責的 Agent 依 check 列的 Fix 修正後重查，'
                f'不要問使用者；同一動作退回超過 {SEND_BACK_LIMIT} 次才轉主控（escalate）'), None
    if exempt:
        if result['verdict'] == 'allow' or set(result['reason_kinds']) - {*USER_ONLY_KINDS, 'error'}:
            return f'{detail} 不符合免諮詢條件，請改依參謀流程處理', None
        if 'error' in result['reason_kinds']:
            return None, f'{detail} 免諮詢重查無法判斷，未攔下'
    if result['verdict'] != 'allow':
        return None, None
    if sent:
        return None, f'{detail} 此題目前已預先授權，可由使用者決定撤回'
    step = '外觀修改交參謀定案' if action == 'appearance' else '直接以 lat.py preauth do 執行'
    return f'{detail} 尚未送出，已預先授權，{step}', None


def deploy_flags(sub):
    way = sub.add_mutually_exclusive_group()
    way.add_argument('--rollback', action='store_true', help='deploy: an earlier version of the site')
    way.add_argument('--hotfix', action='store_true',
                     help='deploy: an approved hotfix, from the production branch straight to the production site')
    sub.add_argument('--partial', action='store_true', help='deploy: only some services were updated')
    sub.add_argument('--full', action='store_true', help='deploy by runbook: the whole maintenance deploy')


def register(subparsers):
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--workspace', help='Git worktree (or, for a controller outside Git, '
                                            'its folder) to check from; default the current '
                                            'directory')
    common.add_argument('--session-id', help='controller session ID; default '
                                             '$CLAUDE_CODE_SESSION_ID, then $CODEX_THREAD_ID')
    across = argparse.ArgumentParser(add_help=False)
    across.add_argument('--controller-workspace',
                        help="the controller's own repo or folder, holding its session record, when the "
                             'action is in the repo --workspace names; default --workspace')
    parser = subparsers.add_parser('preauth', help='Check, execute and report authorized actions')
    parser.set_defaults(func=dispatch)
    commands = parser.add_subparsers(dest='command', required=True)
    sub = commands.add_parser('check', parents=[common, across], help='allow or ask for one action')
    sub.add_argument('--action', required=True, help=', '.join((*ACTIONS, DEPLOY)))
    sub.add_argument('--branch', help='target branch (merge, push, deploy)')
    deploy_flags(sub)
    sub.add_argument('--commit', help='commit the action uses')
    sub.add_argument('--json', action='store_true')
    sub.add_argument('--cannot-fix', metavar='WHY',
                     help='no agent can fix the reasons, or the user agreed to an exception: escalate now, '
                          'so that a question with this action shows the user every reason')
    sub = commands.add_parser('objection', parents=[common],
                              help="the suite gate's pre-push hook: whether a later answer ends an "
                                   'earlier yes to this action (JSON)')
    sub.add_argument('--decisions', required=True, help='folder of the decision records')
    sub.add_argument('--action', required=True, choices=BRANCH_ACTIONS)
    sub.add_argument('--branch', required=True)
    sub.add_argument('--commit', required=True)
    commands.add_parser('show', parents=[common],
                        help='effective settings and where each value came from')
    sub = commands.add_parser('grant', parents=[common],
                              help='write one rule a human-answered decision record names')
    sub.add_argument('--layer', required=True, choices=('global', 'project'))
    sub.add_argument('--action', required=True, help=', '.join(ACTIONS) + f', spend, {BRANCH_TARGET}')
    sub.add_argument('--branch', help=f'with --action {BRANCH_TARGET}: a branch in [branch_targets]')
    sub.add_argument('--set', metavar='SWITCH=true|false',
                     help=f'with --action {BRANCH_TARGET}: {", ".join(SWITCHES.values())}')
    sub.add_argument('--close-always', choices=tuple(SWITCHES),
                     help=f'with --action {BRANCH_TARGET}: close the standing yes to this one action')
    sub.add_argument('--site', help=f'with --close-always {DEPLOY}: the site of that standing yes')
    sub.add_argument('--allow', choices=('true', 'false'))
    sub.add_argument('--per-case-usd', type=float, help='with --action spend: one charge at most')
    sub.add_argument('--per-month-usd', type=float, help='with --action spend: one Taipei month at most')
    sub.add_argument('--branches', nargs='+', help='branch names')
    sub.add_argument('--source', required=True, help='decision record ID with the answer')
    for name, text in (('book-spend', 'count a charge the user approved, when recording the answer did not'),
                       ('release-spend', 'stop counting an overruled settlement whose charge never happened')):
        sub = commands.add_parser(name, parents=[common], help=text)
        sub.add_argument('--source', required=True, help='decision record ID of the spend question')
        if name == 'release-spend':
            sub.add_argument('--reason', required=True)
    commands.add_parser('report', parents=[common, across],
                        help="this round's records, grouped for the delivery report")
    hold = commands.add_parser('hold', help='commits the user chose to merge but not push: '
                                            'push and deploy-prod checks ask while they stay held')
    holds = hold.add_subparsers(dest='hold_command', required=True)
    for name, text in (('add', 'hold commits under the decision the user answered'),
                       ('release', 'release held commits under a later human-answered '
                                   'decision')):
        sub = holds.add_parser(name, parents=[common], help=text)
        sub.add_argument('--commit', nargs='+', required=True, help='commits (any Git name)')
        sub.add_argument('--decision', required=True, help='decision record ID')
        sub.add_argument('--by', required=True, help='who registers it (HCOM name)')
    sub = holds.add_parser('list', parents=[common], help='every hold, released ones included')
    sub.add_argument('--json', action='store_true')
    sub = commands.add_parser('do', parents=[common, across],
                              help='check, notify, run a command, notify, record: stops at the '
                                   'first step that fails; merge and push send no notices')
    sub.add_argument('--kind', choices=('correction', 'bug-intake', 'appearance-intake', 'preview-notice'))
    sub.add_argument('--note', help='correction: what was wrong; preview-notice: what the user was told')
    sub.add_argument('--outcome', choices=tuple(NOTICE_OUTCOMES), help='preview-notice')
    sub.add_argument('--action', choices=(*ACTIONS, DEPLOY))
    sub.add_argument('--commit', help='commit the action uses')
    sub.add_argument('--branch', help='target branch for merge, push or deploy')
    sub.add_argument('--question', help='ID of the approval decision')
    sub.add_argument('--note-read', help='how the note on the yes answer was met')
    sub.add_argument('--source', help="bug-intake, appearance-intake: where the user's own "
                                      'message is')
    sub.add_argument('--issue', help='bug-intake, appearance-intake: the tracker issue opened')
    sub.add_argument('--self-reported', help='bug-intake: why the user reported it in person')
    sub.add_argument('--clear-expected', help='bug-intake: what is wrong and what it should be')
    sub.add_argument('--single-ticket', help='bug-intake: why one ticket finishes it')
    sub.add_argument('--restores-stated', help="bug-intake: why the fix only restores what the "
                                               'user described')
    sub.add_argument('--no-existing-guard', help='bug-intake: which tests and docs were checked, '
                                                 'none stating the behaviour is intended')
    sub.add_argument('--to', nargs='+', metavar='NAME', help='notify these controllers')
    deploy_flags(sub)
    sub.add_argument('run', nargs=argparse.REMAINDER, metavar='command',
                     help='after --: the command to run; not for deploy, whose site names it, unless by runbook')
    sub = commands.add_parser('site-unlock', parents=[common],
                              help='release a shared site after its acceptance, or repair the lock file; prints JSON')
    sub.add_argument('--site', help='the site to unlock or repair')
    sub.add_argument('--expected-revision', type=int, help='unlock: the revision of the lock you saw')
    sub.add_argument('--repair-entry', action='store_true', help='remove only the corrupt entry of --site')
    sub.add_argument('--reset-corrupt', action='store_true',
                     help='the whole file is corrupt: move it to site-locks.json.corrupt.<UTC> and start anew')
    sub.add_argument('--expected-sha256', help='repair or reset: file_sha256 of the lock file you saw')
    sub = commands.add_parser('pre-push', help='Git pre-push hook: refuse pushing held commits, '
                                               'and a push by an active controller that `do` '
                                               'did not start (reads the refs on stdin)')
    sub.add_argument('remote')
    sub.add_argument('url', nargs='?')


def cmd_site_unlock(args):
    import lat_site_locks as site_locks
    return site_locks.cmd_unlock(args)


COMMANDS = dict(check=cmd_check, objection=cmd_objection, show=cmd_show, grant=cmd_grant, report=cmd_report,
                do=cmd_do, hold=cmd_hold, **{'pre-push': cmd_pre_push, 'site-unlock': cmd_site_unlock,
                                                     'book-spend': cmd_spend, 'release-spend': cmd_spend})


def dispatch(args):
    try:
        return COMMANDS[args.command](args)
    except Refused as error:
        print(f'lat-preauth: refused, nothing changed: {error}', file=sys.stderr)
        return 1
    except DO_ERRORS as error:
        print(f'lat-preauth: {error}', file=sys.stderr)
        return 2
