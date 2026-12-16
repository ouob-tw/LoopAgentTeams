#!/usr/bin/env python3
"""Work ledger for one LAT orchestrator round (stdlib only).

Only this program writes the ledger. Each write replaces the JSON file atomically under a
lock, rewrites the seal (SHA-256 of the file) and appends the new snapshot to the journal
beside it. A read refuses a ledger whose seal does not match (a hand edit, even a well-formed
one) or whose content is malformed; `repair` recovers either case with a stated reason.
Closing an item needs evidence the program can find: a commit reachable from a branch, a
suite-gate record fingerprint, or a non-empty file. The program only checks that evidence
exists; whether the work passed acceptance stays the orchestrator's call. A gate record that
passed only on the automatic rerun of failed test files counts only with `--rerun-ack`, a
review result that names it.
A row added with `--tiny` (the tiny-change lane, with the orchestrator's two declarations) marks
every row of its ticket; `review-result --tiny-confirm` records the reviewer's confirmation of
the four limits after running the tiny check (review-size.py) on the row's work.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import getpass
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(1, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
from _lat_common import (full_hcom_name, read_hcom_list, resolve_agent_name, run_cli,
                         same_controller, shared_lat_dir, write_text_atomic)
from _lat_tracker import read_issue, tracker_repo
from lat_decision_status import read_decision_session, read_decision_status
from transcript import current_settings

LAT_DIR = Path(__file__).resolve().parents[1]
# Overrides for tests: a fixed clock, another suite-gate script and a file for `hcom list --json`.
NOW_ENV = 'LAT_LEDGER_NOW'
GATE_ENV = 'LAT_LEDGER_SUITE_GATE'
HCOM_LIST_ENV = 'LAT_LEDGER_HCOM_LIST'
# ... and a JSON file {name: object} standing in for `hcom list <name> --json`.
HCOM_AGENTS_ENV = 'LAT_LEDGER_HCOM_AGENTS'
READ_ONLY = ('next', 'check', 'show', 'problems')
VERSION = 1
STAGES = {'impl': '實作', 'review': '審查', 'qa-draft': 'QA 草稿', 'qa': '驗收',
          'merge': '整合', 'spec-review': 'Spec 審查', 'research': '研究', 'advisor': '參謀',
          'other': '其他'}
STATUSES = {'unassigned': '未派', 'assigned': '已派', 'in_progress': '進行中',
            'blocked': '受阻', 'parked': '擱置', 'done': '已結案', 'cancelled': '已取消'}
KINDS = ('commit', 'gate', 'file')
OPEN = ('assigned', 'in_progress', 'blocked')
DEP_CANCELLED = '依賴已取消'
UNATTENDED_SCRIPT = Path(__file__).resolve().parent / 'lat-unattended.py'
CARD_FIELD = re.compile(r'-\s+([^：:\n]+)[：:]\s*(.*)')
CARD_CLOSED = ('committed', 'merged', 'completed')
RELATIVE = re.compile(r'\+(\d+)([mhd])')
ROUND_LEDGER = re.compile(r'(.+)-r(\d+)\.json')
# The tool keeps each row's deadline at its estimate plus this; it only drives stall alarms.
DEADLINE_AFTER_ESTIMATE = timedelta(hours=1)
# The ticket layer `show` builds from the rows. Each progress step but merged and deployed is
# made of the rows of these stages; the deployed step exists only where the project has a
# successful production deploy in its deploy history.
STEPS = {'draft': '草稿', 'impl': '實作', 'review': '審查', 'qa': '驗收', 'merged': '合併',
         'deployed': '上線'}
STEP_STAGES = {'draft': ('qa-draft',), 'impl': ('impl',), 'review': ('review',), 'qa': ('qa',)}
STEP_MARKS = {'done': '✓', 'active': '●', 'pending': '○', 'skipped': '—'}
# A ticket's state, by precedence: any open row decides it, else how far its delivery went.
TICKET_STATES = {'parked': '擱置', 'in_progress': '進行中', 'blocked': '受阻',
                 'assigned': '已派', 'unassigned': '未派', 'deployed': '已上線', 'merged': '已合併',
                 'done': '已結案', 'cancelled': '已取消'}
DEPLOY_ACTION = 'deploy-prod'
TITLE_TIMEOUT_SECONDS = 10
TITLE_BUDGET_SECONDS = 20
QUALIFIED_TICKET = re.compile(r'([\w.-]+/[\w.-]+)#(\d+)')
# Reading what an agent really runs on: the effort words a task card's model field may end
# with, and how much of a transcript's end is searched for the latest turn's settings.
EFFORTS = ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
TRANSCRIPT_TAIL_BYTES = 4 << 20
UNVERIFIED = '未查證'
# A reviewer given by its Claude sub-agent id, and the word that marks a review sub-agent.
SUBAGENT_ID = re.compile(r'(?:agent-)?(a[0-9a-f]{16})')
REVIEW_DESCRIPTION = 'review'
TINY_DECLARED = ['no-feature', 'no-format-change']
# The problem log: one file per project in the shared .lat, the fixed stages a problem can be
# found in (in the order work reaches them), and the levels. Problems found after merging are
# recorded by the orchestrator and may name 不明 instead of the ticket that caused them.
PROBLEMS_FILE = 'problems.jsonl'
PROBLEM_STAGES = {'self': '自查', 'test': '自動測試', 'review': '審查', 'qa': '驗收',
                  'post-merge': '合併後測試', 'suite': '背景整套',
                  'post-deploy-user': '上線後（使用者）', 'post-deploy': '上線後（其他）'}
LATE_STAGES = ('post-merge', 'suite', 'post-deploy-user', 'post-deploy')
LEVELS = ('甲', '乙', '丙')
UNKNOWN_TICKET = '不明'
# A ticket line shows a stage's count even at 0 once this progress step is done.
ZERO_SHOWN = {'review': 'review', 'qa': 'qa', 'post-deploy-user': 'deployed'}


class Failure(Exception):
    """The request cannot be served; the message goes to stderr."""


def now():
    fixed = os.environ.get(NOW_ENV)
    return parse_time(fixed, base=None) if fixed else datetime.now(timezone.utc)


def parse_time(text, base):
    """ISO 8601 (naive means local time) or +N[m|h|d] from base; returns aware UTC."""
    match = RELATIVE.fullmatch(text.strip())
    if match and base is not None:
        unit = {'m': 'minutes', 'h': 'hours', 'd': 'days'}[match.group(2)]
        return base + timedelta(**{unit: int(match.group(1))})
    try:
        value = datetime.fromisoformat(text.strip().replace('Z', '+00:00'))
    except ValueError as error:
        raise Failure(f'invalid time {text!r}: use ISO 8601 or +N[m|h|d]') from error
    if value.tzinfo is None:
        value = value.astimezone()
    return value.astimezone(timezone.utc)


def stamp(value):
    return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def loads_time(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


def actor(args):
    return args.by


def resolve_names(args):
    """Turn --by (default $HCOM_INSTANCE_NAME), --orchestrator and --agent into HCOM full names
    before anything is written; without any HCOM name the OS user acts. An unreadable HCOM
    list refuses the command rather than writing a name it could not check."""
    by = args.by or os.environ.get('HCOM_INSTANCE_NAME')
    # (attribute, flag, name): init takes --orchestrator, assign/reassign --agent.
    names = [('by', '--by', by),
             ('orchestrator', '--orchestrator', getattr(args, 'orchestrator', None))]
    if not getattr(args, 'native', False):
        names.append(('agent', '--agent', getattr(args, 'agent', None)))
    names = [entry for entry in names if entry[2]]
    if names:
        agents = {item['name'] for item in read_hcom_list(HCOM_LIST_ENV)
                  if isinstance(item.get('name'), str)}
        for attribute, flag, name in names:
            try:
                setattr(args, attribute, full_hcom_name(agents, name, flag))
            except ValueError:
                # A reviewer HCOM does not list (a native sub-agent) records its own review
                # result under the name it was given: --by equal to one of the --reviewer names.
                if attribute != 'by' or name not in (getattr(args, 'reviewer', None) or []):
                    raise
                args.by = name
    if not by:
        args.by = getpass.getuser()


def item_ids(text):
    try:
        return sorted({int(part) for part in text.split(',') if part.strip()})
    except ValueError as error:
        raise Failure(f'invalid item list {text!r}: use comma-separated numbers') from error


def deadline_for(estimate):
    """The deadline the tool keeps for an estimate stamp; None without an estimate."""
    return stamp(loads_time(estimate) + DEADLINE_AFTER_ESTIMATE) if estimate else None


def ignore_deadline(args):
    """--deadline is still accepted from older callers but no longer set by hand."""
    if getattr(args, 'deadline', None):
        print('lat-ledger: --deadline ignored; the deadline is now the estimate + 1h, '
              'set by start/update --eta', file=sys.stderr)


def kinds_of(values):
    kinds = []
    for value in values:
        for part in value.split(','):
            part = part.strip()
            if part not in KINDS:
                raise Failure(f'unknown evidence kind {part!r}; use {", ".join(KINDS)}')
            if part not in kinds:
                kinds.append(part)
    return kinds


# ---- storage --------------------------------------------------------------------------

class Store:
    def __init__(self, path):
        path = Path(path)
        if not path.is_absolute():
            raise Failure(f'--ledger must be an absolute path: {path}')
        self.path = path
        self.seal = path.with_name(path.name + '.seal')
        self.journal = path.with_name(path.name + '.journal.jsonl')
        self.lock = path.with_name(path.name + '.lock')


def serialize(doc):
    return json.dumps(doc, indent=2, ensure_ascii=False) + '\n'


def digest(data):
    return hashlib.sha256(data).hexdigest()


@contextmanager
def locked(store, exclusive):
    store.path.parent.mkdir(parents=True, exist_ok=True)
    with open(store.lock, 'a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield


def validate(doc):
    """Raise ValueError naming the first structural problem."""
    if not isinstance(doc, dict) or doc.get('version') != VERSION:
        raise ValueError(f'expected an object with version {VERSION}')
    for key in ('workspace', 'created_at'):
        if not isinstance(doc.get(key), str):
            raise ValueError(f'{key} must be a string')
    if not isinstance(doc.get('history'), list) or not isinstance(doc.get('next_id'), int):
        raise ValueError('history must be a list and next_id a number')
    titles = doc.get('titles', {})  # ledgers made before ticket titles have none
    if not isinstance(titles, dict) or not all(isinstance(v, str) for v in titles.values()):
        raise ValueError('titles must map tickets to text')
    for key in ('reviews', 'participants'):  # ledgers made before review results have none
        entries = doc.get(key, [])
        if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
            raise ValueError(f'{key} must be a list of objects')
    items = doc.get('items')
    if not isinstance(items, list):
        raise ValueError('items must be a list')
    seen = set()
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get('id'), int):
            raise ValueError('every item needs a numeric id')
        if item['id'] in seen or item['id'] >= doc['next_id']:
            raise ValueError(f'item {item["id"]}: duplicate or out-of-range id')
        seen.add(item['id'])
        if item.get('status') not in STATUSES or item.get('stage') not in STAGES:
            raise ValueError(f'item {item["id"]}: unknown status or stage')
        kinds = item.get('evidence_kinds')
        if not isinstance(kinds, list) or not kinds or any(k not in KINDS for k in kinds):
            raise ValueError(f'item {item["id"]}: invalid evidence kinds')
        if not isinstance(item.get('depends_on'), list) or not isinstance(item.get('history'), list):
            raise ValueError(f'item {item["id"]}: depends_on and history must be lists')
        if not isinstance(item.get('evidence'), dict):
            raise ValueError(f'item {item["id"]}: evidence must be an object')
    for item in items:
        if any(dep not in seen for dep in item['depends_on']):
            raise ValueError(f'item {item["id"]}: depends on a missing item')


def parse_ledger(data):
    doc = json.loads(data.decode('utf-8'))
    validate(doc)
    return doc


def load(store):
    """Return (doc, raw bytes); refuse a missing, malformed or unsealed ledger."""
    try:
        data = store.path.read_bytes()
    except FileNotFoundError:
        if store.journal.exists():
            raise Failure(f'ledger missing: {store.path}; rebuild it with '
                          'repair --from-journal --reason "<why>"') from None
        raise Failure(f'no ledger at {store.path}; create it with init') from None
    try:
        doc = parse_ledger(data)
    except (ValueError, UnicodeError) as error:
        raise Failure(f'ledger is malformed ({error}): {store.path}; rebuild it with '
                      'repair --from-journal --reason "<why>"') from error
    try:
        sealed = store.seal.read_text().strip()
    except FileNotFoundError:
        sealed = None
    if sealed != digest(data):
        raise Failure(f'ledger was modified outside lat-ledger (seal mismatch): {store.path}; '
                      'inspect the change, then accept it with repair --reason "<why>"')
    if journal_tail_seal(store) != sealed:
        raise Failure(f'journal does not end with this ledger state (a write did not finish): '
                      f'{store.journal}; inspect the ledger, then accept it with '
                      'repair --reason "<why>"')
    return doc, data


def journal_tail_seal(store):
    """Seal of the last journal line, or None when it cannot be read."""
    try:
        with open(store.journal, 'rb') as stream:
            stream.seek(0, os.SEEK_END)
            end = position = stream.tell()
            tail = b''
            while position and tail.count(b'\n') < 2:
                position = max(0, position - 65536)
                stream.seek(position)
                tail = stream.read(end - position)
        return json.loads(tail.rstrip(b'\n').rpartition(b'\n')[2])['seal']
    except (OSError, ValueError, KeyError, TypeError):
        return None


def save(store, doc, expected, entry):
    """Atomic replace, seal, then journal; `entry` describes the change for the journal."""
    text = serialize(doc)
    data = write_text_atomic(store.path, text, expected=expected, mode=0o644)
    sealed = digest(data)
    write_text_atomic(store.seal, sealed + '\n', mode=0o644)
    line = json.dumps(dict(entry, seal=sealed, snapshot=doc), ensure_ascii=False) + '\n'
    with open(store.journal, 'a+b') as stream:
        if stream.tell():
            stream.seek(-1, os.SEEK_END)
            if stream.read(1) != b'\n':
                line = '\n' + line  # an interrupted append left a partial line; end it
        stream.write(line.encode('utf-8'))
        stream.flush()
        os.fsync(stream.fileno())


def read_journal(store):
    """The last journal snapshot, checked against its seal; Failure when unusable.

    Earlier unreadable lines (a partial append that a later write ended) are skipped with a
    warning, since every line holds a full snapshot; the last line must be valid.
    """
    try:
        lines = store.journal.read_bytes().splitlines()  # decode per line: a cut-off
        # append may end inside a multibyte character
    except FileNotFoundError:
        raise Failure(f'journal missing: {store.journal}; the ledger cannot be rebuilt and '
                      'no empty ledger is created') from None
    except OSError as error:
        raise Failure(f'journal unreadable: {error}') from error
    if not lines:
        raise Failure(f'journal is empty: {store.journal}; the ledger cannot be rebuilt')
    try:
        entry = json.loads(lines[-1])
        snapshot = entry['snapshot']
        validate(snapshot)
        if digest(serialize(snapshot).encode('utf-8')) != entry['seal']:
            raise ValueError('snapshot does not match its seal')
    except (ValueError, KeyError, TypeError) as error:
        raise Failure(f'journal line {len(lines)} is corrupt ({error}): {store.journal}; '
                      'the ledger cannot be rebuilt and no empty ledger is created') from error
    for number, line in enumerate(lines[:-1], 1):
        try:
            json.loads(line)['seal']
        except (ValueError, KeyError, TypeError):
            print(f'lat-ledger: warning: skipped unreadable journal line {number}',
                  file=sys.stderr)
    return snapshot


@contextmanager
def transaction(args, action, item_id=None, reason=None):
    """Load under an exclusive lock, yield the document, save when the body succeeds."""
    store = Store(args.ledger)
    with locked(store, exclusive=True):
        doc, data = load(store)
        yield doc
        doc['updated_at'] = stamp(now())
        save(store, doc, data, {'at': doc['updated_at'], 'by': actor(args), 'action': action,
                                'item': item_id, 'reason': reason})


def read_only(args):
    store = Store(args.ledger)
    with locked(store, exclusive=False):
        return load(store)[0]


def find(doc, item_id):
    for item in doc['items']:
        if item['id'] == item_id:
            return item
    raise Failure(f'no item {item_id} in the ledger')


def record(args, item, action, changes, reason=None):
    """Apply {field: new} to the item and add one history entry with old -> new."""
    diff = {}
    for field, value in changes.items():
        if item.get(field) != value:
            diff[field] = [item.get(field), value]
            item[field] = value
    item['history'].append({'at': stamp(now()), 'by': actor(args), 'action': action,
                            'changes': diff, 'reason': reason})


def block_for_cancelled_dependency(args, item, why):
    """Block an open item; an item already blocked keeps its own reason after the prefix."""
    if item['status'] == 'blocked':
        if item['blocked_reason'].startswith(DEP_CANCELLED):
            return
        changes = {'blocked_reason': f'{DEP_CANCELLED}；{item["blocked_reason"]}'}
    elif item['status'] in ('unassigned', 'assigned', 'in_progress'):
        changes = {'status': 'blocked', 'blocked_from': item['status'],
                   'blocked_reason': DEP_CANCELLED}
    else:
        return
    record(args, item, 'block', changes, why)


def sync_cancelled_dependencies(args, doc, item, why):
    """Block while any dependency is cancelled; release that block once none is."""
    if any(find(doc, dep)['status'] == 'cancelled' for dep in item['depends_on']):
        block_for_cancelled_dependency(args, item, why)
    elif item['status'] == 'blocked' and item['blocked_reason'].startswith(DEP_CANCELLED):
        rest = item['blocked_reason'][len(DEP_CANCELLED) + 1:]
        if rest:
            record(args, item, 'block', {'blocked_reason': rest}, why)
        else:
            record(args, item, 'unblock', {'status': item['blocked_from'], 'blocked_from': None,
                                           'blocked_reason': None}, why)


def require_status(item, allowed, action):
    if item['status'] not in allowed:
        raise Failure(f'item {item["id"]} is {item["status"]}; {action} needs '
                      + ' or '.join(allowed))


def required_text(label, value):
    if value is None or not value.strip():
        raise Failure(f'{label} is required and must not be empty')
    return value.strip()


# ---- evidence -------------------------------------------------------------------------

def gate_script():
    return Path(os.environ.get(GATE_ENV) or
                LAT_DIR.parent / 'three-tier-testing-legacy' / 'scripts' / 'suite-gate.py')


def check_repo(path):
    """Return (absolute repo path, problem); the path must be inside a git repository."""
    if not Path(path).is_absolute():
        return None, f'--repo {path}: must be an absolute path'
    try:
        run_cli(['git', '-C', path, 'rev-parse', '--git-dir'], timeout=30)
    except ValueError:
        return None, f'--repo {path}: not a git repository'
    return str(Path(path)), None


def branch_exists(repo, branch):
    try:
        run_cli(['git', '-C', repo, 'rev-parse', '--verify', '--quiet', f'{branch}^{{commit}}'],
                timeout=30)
        return True
    except ValueError:
        return False


def default_branches(repo):
    """The repo's default branch as the refs that exist: what origin/HEAD names, else (no
    origin/HEAD, or it names a gone ref) main or master, each local or remote-tracking."""
    try:
        head = run_cli(['git', '-C', repo, 'symbolic-ref', '--quiet', '--short',
                        'refs/remotes/origin/HEAD'], timeout=30).strip()
        named = [head.removeprefix('origin/'), head]
    except ValueError:
        named = []
    for candidates in (named, ['main', 'master', 'origin/main', 'origin/master']):
        found = [branch for branch in candidates if branch_exists(repo, branch)]
        if found:
            return found
    return []


def reachable(repo, sha, branches):
    for branch in branches:
        try:
            run_cli(['git', '-C', repo, 'merge-base', '--is-ancestor', sha, branch], timeout=30)
            return True
        except ValueError:
            continue
    return False


FULL_COMMIT = re.compile(r'[0-9a-f]{40}')


def existing_commits(repo, commits):
    """The full commit IDs among `commits` (any case) that are in `repo`, lower-cased; None
    when git could not tell."""
    full = list(dict.fromkeys(c.lower() for c in commits if FULL_COMMIT.fullmatch(c.lower())))
    if not full:
        return frozenset()
    try:
        found = run_cli(['git', '-C', repo, 'rev-list', '--no-walk', '--ignore-missing', *full],
                        timeout=30).split()
    except ValueError:
        return None
    return frozenset(found) & frozenset(full)


def carrying(repo, sha, tips):
    """Those of `tips` (full commit IDs in `repo`) that `sha` is an ancestor of, or is: what
    `reachable(repo, sha, [tip])` answers for each, in two git runs; None when git could not
    tell (also for a `sha` that is not a commit there, which the one-by-one check answers)."""
    try:
        full = run_cli(['git', '-C', repo, 'rev-parse', '--verify', '--quiet', '--end-of-options',
                        f'{sha}^{{commit}}'], timeout=30).strip()
        after = set(run_cli(['git', '-C', repo, 'rev-list', '--ancestry-path', f'^{full}',
                             *sorted(tips)], timeout=30).split())
    except ValueError:
        return None
    return frozenset(tip for tip in tips if tip == full or tip in after)


def owning_checkout(path):
    """The main checkout of the repo `path` is in (a bare repo stands for itself), or None."""
    try:
        common = Path(run_cli(['git', '-C', str(path), 'rev-parse', '--path-format=absolute',
                               '--git-common-dir'], timeout=30).strip())
    except ValueError:
        return None
    return str(common.parent if common.name == '.git' else common)


def main_checkouts(doc, item):
    """Where a row's commit can still be when its repo is gone: the checkout noted at closing,
    the one holding the gone path (a task worktree under <checkout>/.worktrees, and rows closed
    before the note existed or after the removal), then the ledger's workspace."""
    places = [doc['workspace']]
    if item.get('repo'):
        existing = next((p for p in Path(item['repo']).parents if p.is_dir()), None)
        places[:0] = [item.get('main_checkout'), owning_checkout(item['repo']),
                      owning_checkout(existing)]
    return list(dict.fromkeys(place for place in places if place))


def point_at_merge_target(doc, item, branch):
    """The row's changes once its work is on `branch`, named by the orchestrator: from here on
    the row is checked there, whatever happens to its worktree and task branch. Refused unless
    every commit on the row has reached it, in a main checkout that has it."""
    commits, looked = item['evidence'].get('commit', []), []
    for place in main_checkouts(doc, item):
        if not branch_exists(place, f'refs/heads/{branch}'):
            looked.append(f'{place}: no branch {branch}')
            continue
        missing = [sha for sha in commits if not reachable(place, sha, [branch])]
        if not missing:
            return {'branch': branch, **({'repo': place} if item.get('repo') else {})}
        looked.append(f'{place}: {", ".join(missing)} is not reachable from {branch}')
    raise Failure(f'item {item["id"]} not on {branch}; checked ' + '; '.join(looked))


def verify_commit_after_removal(doc, item, value):
    """The row's repo is gone: only the integration branch of a main checkout can vouch for the
    commit, or that checkout's default branch where the name is unrecorded or not there. A
    surviving task branch does not count, since the work has not landed."""
    sha, looked = None, []
    for place in main_checkouts(doc, item):
        try:
            sha = run_cli(['git', '-C', place, 'rev-parse', '--verify', '--quiet',
                           f'{value}^{{commit}}'], timeout=30).strip()
        except ValueError:
            looked.append(f'{place}: commit {value} not found')
            continue
        integration = doc.get('integration_branch')
        branches = ([integration] if integration and branch_exists(place, integration)
                    else default_branches(place))
        if not branches:
            looked.append(f'{place}: no integration or default branch')
        elif reachable(place, sha, branches):
            return sha, None
        else:
            looked.append(f'{place}: commit {value} is not reachable from {" or ".join(branches)}')
    return sha, (f'repo {item["repo"]} no longer exists; checked ' + '; '.join(looked) +
                 f'; if the commit reached another branch, name it with `update {item["id"]} '
                 '--repo <main checkout> --branch <branch>`')


def verify_commit(doc, item, value):
    """Return (full sha, problem); the commit must reach the item or integration branch.

    A row with its own repo is checked there (once gone, see verify_commit_after_removal). The
    branches are only enforced where they exist in that repo, since the integration branch name
    belongs to the workspace. A deleted task branch with no integration branch to check leaves
    the repo's default branch."""
    workspace = item.get('repo') or doc['workspace']
    if item.get('repo') and check_repo(workspace)[1]:
        return verify_commit_after_removal(doc, item, value)
    try:
        sha = run_cli(['git', '-C', workspace, 'rev-parse', '--verify', '--quiet',
                       f'{value}^{{commit}}'], timeout=30).strip()
    except ValueError:
        return None, f'commit {value}: not found in {workspace}'
    branches = [b for b in (item.get('branch'), doc.get('integration_branch')) if b]
    if item.get('repo'):
        branches = [b for b in branches if branch_exists(workspace, b)]
        if not branches and not item.get('branch'):
            return sha, None
    elif not branches:
        return sha, f'commit {value}: no branch to check reachability (set --branch on the item)'
    hint = ''
    if not branches or (not doc.get('integration_branch')
                        and not branch_exists(workspace, item['branch'])):
        hint = (f'; task branch {item["branch"]} no longer exists, name the branch the commit '
                f'reached with `update {item["id"]} --branch <branch>`')
        branches = default_branches(workspace)
        if not branches:
            return sha, f'commit {value}: no default branch found in {workspace}{hint}'
    if reachable(workspace, sha, branches):
        return sha, None
    return sha, f'commit {value} is not reachable from {" or ".join(branches)} in {workspace}{hint}'


def verify_gate(doc, value, acks=()):
    """Return (full fingerprint, problem). A record whose newest run passed only on the
    automatic rerun of failed test files is not clean evidence until a recorded review
    acknowledges it (acks: the fingerprints review results named, see rerun_acks())."""
    script = gate_script()
    try:
        output = run_cli([sys.executable, str(script), 'status', '--json', '--fingerprint',
                          value, '--limit', '100000'], timeout=60,
                         failure='suite-gate status failed')
        records = json.loads(output)['records']
    except (ValueError, KeyError, TypeError) as error:
        return None, f'gate record {value}: lookup failed ({error})'
    found = {r.get('fingerprint') or r.get('reused_fingerprint') for r in records
             if isinstance(r, dict)} - {None}
    if value not in found and len(found) > 1:
        return None, f'gate record {value}: prefix matches several fingerprints; give it in full'
    if not found:
        return None, (f'gate record {value}: ' + (summary_id_problem(script, value)
                      or 'no suite-gate record with this fingerprint'))
    full = value if value in found else found.pop()
    ran = [r for r in records if isinstance(r, dict) and r.get('fingerprint') == full
           and r.get('kind') != 'reuse']
    return full, ran and rerun_only_problem(full, ran[-1], acks)


def summary_id_problem(script, value):
    """The message for a value that is a post-merge summary's run id (suite-gate prints it as
    "summary <id>") instead of a fingerprint: it lists the summary's group fingerprints; None
    when no summary's run id starts with value."""
    try:
        output = run_cli([sys.executable, str(script), 'status', '--json', '--limit', '100000'],
                         timeout=60, failure='suite-gate status failed')
        records = json.loads(output)['records']
    except (ValueError, KeyError, TypeError, Failure):
        return None
    for r in records:
        if (isinstance(r, dict) and r.get('kind') == 'affected-summary'
                and str(r.get('run_id') or '').startswith(value)):
            groups = ', '.join(f"{g.get('kind')} {g.get('dir')} {g.get('fingerprint') or '-'} "
                               f"(exit {g.get('exit_code')})" for g in r.get('groups') or [])
            return (f'{value} is a {r.get("purpose")} summary id, not a fingerprint; give one '
                    f'of its group fingerprints: {groups or "none (no group ran)"}')
    return None


def rerun_only_problem(fingerprint, record, acks):
    """Why a record that passed only on the rerun is refused, or None when it did not, or an
    acknowledged fingerprint in acks is a prefix of it."""
    if record.get('exit_code') != 0 or not (record.get('rerun_only') or record.get('flaky')):
        return None
    if any(fingerprint.startswith(ack) for ack in acks):
        return None
    files = ', '.join(str(f.get('file')) for f in record.get('flaky') or []) or 'not recorded'
    return (f'gate record {fingerprint[:12]} PASSED ONLY ON RERUN (failed first: {files}), so '
            'it is not clean evidence: a reviewer must look at those failures, then record it '
            'on this row with `review-result --row <row> '
            f'--reviewer <name> --clean --rerun-ack {fingerprint[:12]} --note "<what the '
            'failures were>"`. Or fix the failing test so the gate passes at the first try')


def rerun_acks(doc, row=None):
    """The gate fingerprints (12+ characters) the recorded reviews acknowledge as looked-at
    rerun-only passes; only the reviews of that row when row is given."""
    return [ack for review in doc.get('reviews') or [] if isinstance(review, dict)
            and (row is None or review.get('row') == row)
            for ack in review.get('rerun_acks') or [] if isinstance(ack, str) and len(ack) >= 12]


def verify_file(value):
    path = Path(value)
    if not path.is_absolute():
        return None, f'file {value}: must be an absolute path'
    try:
        if not path.is_file():
            return None, f'file {value}: does not exist or is not a file'
        if path.stat().st_size == 0:
            return None, f'file {value}: is empty'
    except OSError as error:
        return None, f'file {value}: {error}'
    return str(path), None


def verify(doc, item, evidence):
    """Check every value; return (resolved evidence, problems)."""
    acks = rerun_acks(doc, item['id'])
    resolved, problems = {}, []
    for kind in KINDS:
        for value in evidence.get(kind, []):
            if kind == 'commit':
                full, problem = verify_commit(doc, item, value)
            elif kind == 'gate':
                full, problem = verify_gate(doc, value, acks)
            else:
                full, problem = verify_file(value)
            if problem:
                problems.append(problem)
            else:
                resolved.setdefault(kind, []).append(full)
    return resolved, problems


# ---- task card ------------------------------------------------------------------------

def card_status(path):
    if not path:
        return None, 'no task card'
    try:
        text = Path(path).read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None, f'task card unreadable: {path}'
    for line in text.splitlines():
        match = CARD_FIELD.fullmatch(line.strip())
        if match and match.group(1).strip().lower() == 'status':
            return match.group(2).strip(), None
    return None, f'task card has no status: {path}'


def card_mismatch(item):
    if item['status'] in ('unassigned', 'cancelled'):
        return None
    status, problem = card_status(item.get('card'))
    if problem:
        return problem
    closed = status in CARD_CLOSED
    if item['status'] == 'done' and not closed:
        return f'card says {status}, ledger says done'
    if item['status'] != 'done' and closed:
        return f'card says {status}, ledger says {item["status"]}'
    return None


def update_card(item, resolved):
    """Mirror a close into the task card."""
    commits = resolved.get('commit')
    values = {}
    if card_status(item.get('card'))[0] not in CARD_CLOSED:  # a closed card (e.g. merged) keeps its status
        values['status'] = 'committed' if commits else 'completed'
    if commits:
        values['deliverable commit'] = ', '.join(commits)
    write_card_fields(item, values)


def write_card_fields(item, values):
    """Set the card's fields; a failure only warns (the ledger is authoritative)."""
    path = item.get('card')
    if not path:
        return
    try:
        text = Path(path).read_text(encoding='utf-8')
        lines = text.splitlines(keepends=True)
        for index, line in enumerate(lines):
            match = CARD_FIELD.fullmatch(line.strip())
            if match and match.group(1).strip().lower() in values:
                key = match.group(1).strip()
                ending = '\n' if line.endswith('\n') else ''
                lines[index] = f'- {key}：{values.pop(key.lower())}{ending}'
        write_text_atomic(path, ''.join(lines), expected=text.encode('utf-8'))
    except (OSError, UnicodeError, ValueError) as error:
        print(f'lat-ledger: warning: task card not updated: {error}', file=sys.stderr)


# ---- actual model and effort ------------------------------------------------------------
#
# What an agent really runs on is read when its row is assigned (`card bind` assigns it),
# again at `done`, and for each reviewer when a review result is recorded:
#   1. `hcom list <name> --json` (supported command): the client (`tool`), the session's
#      `transcript_path` and the model of the latest reply (`usage.model`). HCOM keeps no effort.
#   2. That transcript's latest turn: the model and effort it ran with (HCOM's model only when
#      the transcript has no turn yet). Only the end of the file is read (TRANSCRIPT_TAIL_BYTES).
#   3. Whatever is still missing comes from the task card's model field (what the orchestrator
#      meant to use), and the reading is marked unverified. A native sub-agent has no HCOM name
#      to look up, so its reading is unverified, except for a reviewer at review-result whose
#      Claude sub-agent transcript is found beside the recording agent's (`subagent` source).

def card_setting(path):
    """(model, effort) from a task card's `model` field, e.g. "gpt-6-astra medium"; the effort
    is its last word when that is an effort level. (None, None) without a card or field."""
    if not path:
        return None, None
    try:
        text = Path(path).read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None, None
    for line in text.splitlines():
        match = CARD_FIELD.fullmatch(line.strip())
        if match and match.group(1).strip().lower() == 'model':
            words = match.group(2).split()
            if words and words[-1].lower() in EFFORTS:
                return ' '.join(words[:-1]) or None, words[-1].lower()
            return ' '.join(words) or None, None
    return None, None


def hcom_agent(name):
    """`hcom list <name> --json` as a dict; ValueError when HCOM cannot answer for `name`. In
    tests the HCOM_AGENTS_ENV file stands in, and a test that stands in only for the agent list
    gets no live HCOM answer either."""
    fake = os.environ.get(HCOM_AGENTS_ENV)
    if fake:
        try:
            details = json.loads(Path(fake).read_text()).get(name)
        except (OSError, ValueError, AttributeError) as error:
            raise ValueError(f'hcom agent details unreadable: {error}') from error
    elif os.environ.get(HCOM_LIST_ENV):
        raise ValueError('hcom agent details have no stand-in in this test')
    else:
        details = json.loads(run_cli(['hcom', 'list', name, '--json'], timeout=30,
                                     failure='hcom list failed'))
    if not isinstance(details, dict):
        raise ValueError(f'hcom has no agent {name}')
    return details


def transcript_settings(client, path, subagent=False):
    """{model, effort} of the latest turn in the end of a Claude or Codex transcript; None when
    it has none or cannot be read. `subagent`: a sub-agent's own transcript, whose records are
    all marked as a side chain."""
    if client not in ('claude', 'codex') or not isinstance(path, str) or not path:
        return None
    try:
        with open(path, 'rb') as stream:
            size = stream.seek(0, os.SEEK_END)
            stream.seek(max(0, size - TRANSCRIPT_TAIL_BYTES))
            lines = stream.read().split(b'\n')
    except OSError:
        return None
    if size > TRANSCRIPT_TAIL_BYTES:
        lines = lines[1:]  # starts inside a line
    records = []
    for line in lines[:-1]:  # the last line may still be being written
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if isinstance(record, dict):
            if subagent:
                record.pop('isSidechain', None)
            records.append(record)
    return current_settings(client, records)


def read_settings(name, card=None, native=False):
    """One reading of what agent `name` runs on: client, model, effort, where each came from,
    whether it is verified (model and effort both read live) and why not."""
    live, problem = {}, None
    if native:
        problem = 'native sub-agent without an HCOM name'
    else:
        try:
            details = hcom_agent(name)
            client = details.get('tool') if isinstance(details.get('tool'), str) else None
            usage = details.get('usage') if isinstance(details.get('usage'), dict) else {}
            latest = transcript_settings(client, details.get('transcript_path')) or {}
            live = {'client': client,
                    # The latest turn's model goes with its effort; HCOM's may still name
                    # the reply before a model switch, so it only fills a gap.
                    'model': (('transcript', latest['model']) if latest.get('model') else
                              ('hcom', usage.get('model') if isinstance(usage.get('model'), str)
                               else None)),
                    'effort': ('transcript', latest.get('effort'))}
        except ValueError as error:
            problem = ' '.join(str(error).split())
    intended = dict(zip(('model', 'effort'), card_setting(card)))
    reading = {'client': live.get('client'), 'native': native, 'at': stamp(now())}
    sources = {}
    for field in ('model', 'effort'):
        source, value = live.get(field, (None, None))
        if not value:
            source, value = ('card', intended[field]) if intended[field] else (None, None)
        reading[field], sources[field] = value, source
    reading['sources'] = sources
    reading['verified'] = all(sources[field] in ('hcom', 'transcript')
                              for field in ('model', 'effort'))
    if not reading['verified']:
        reading['problem'] = problem or 'HCOM and the transcript lack ' + ' and '.join(
            field for field in ('model', 'effort') if sources[field] not in ('hcom', 'transcript'))
    return reading


def review_subagents(folder, windows):
    """(transcripts, older): the sub-agents described as a review and written after the newest
    of `windows` that has any; `older` when that is not the first window. Older ones are still
    read, as with one record per reviewer the reviewers of a round all finished before its first
    record."""
    written = []
    for meta in folder.glob('agent-*.meta.json'):
        try:
            description = json.loads(meta.read_text(encoding='utf-8'))['description']
            if REVIEW_DESCRIPTION in description.lower():
                transcript = meta.with_name(meta.name.removesuffix('.meta.json') + '.jsonl')
                written.append((transcript.stat().st_mtime, transcript))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    for index, since in enumerate(windows):
        found = [path for at, path in written if at > since]
        if found:
            return found, index > 0
    return [], False


def subagent_reading(args, name, agents):
    """The reading of reviewer `name`, which HCOM does not list, from the Claude sub-agent
    transcripts beside the recording agent's own; ValueError saying why when there is none."""
    # --by is that agent, except when the sub-agent records its own review under its own name:
    # then it is the session the command runs in.
    by = args.by if args.by in agents else os.environ.get('HCOM_INSTANCE_NAME') or args.by
    details = hcom_agent(by)
    path = details.get('transcript_path')
    if details.get('tool') != 'claude' or not isinstance(path, str) or not path:
        raise ValueError(f'{by} has no Claude transcript to hold sub-agents')
    folder = Path(path).with_suffix('') / 'subagents'
    given, older = SUBAGENT_ID.fullmatch(name), False
    if given:
        found = [folder / f'agent-{given.group(1)}.jsonl']
        if not found[0].is_file():
            raise ValueError(f'{by} has no sub-agent transcript {found[0].name}')
    else:
        doc = read_only(args)
        item = find(doc, args.row)
        times = [review['at'] for review in reversed(doc.get('reviews', []))
                 if review['row'] == item['id']]
        times.append(item.get('started_at') or item.get('assigned_at'))
        found, older = review_subagents(folder,
                                        [loads_time(at).timestamp() for at in times if at])
    if not found:
        raise ValueError(f'no review sub-agent of {by} in this review window')
    settings = [transcript_settings('claude', str(path), subagent=True) or {} for path in found]
    values = {(one.get('model'), one.get('effort')) for one in settings}
    if len(values) > 1:
        raise ValueError(f'review sub-agents of {by} ran with different settings')
    model, effort = values.pop()
    if not model or not effort:
        raise ValueError(f'the sub-agent transcript of {by} lacks model or effort')
    reading = {'client': 'claude', 'native': True, 'at': stamp(now()), 'model': model,
               'effort': effort, 'sources': {'model': 'subagent', 'effort': 'subagent'},
               'verified': not older}
    if older:
        reading['problem'] = ('from review sub-agents older than the latest review record of '
                              'this row')
    return reading


def reviewer_reading(args, name, agents):
    """What reviewer `name` runs on: asked from HCOM when it is listed, else read from the
    sub-agent transcripts. `agents`: the HCOM names, empty when the list could not be read."""
    if name in agents:
        return read_settings(name)
    reading = read_settings(name, native=True)
    if agents:
        try:
            return subagent_reading(args, name, agents)
        except (ValueError, OSError, Failure) as error:
            reading['problem'] += '; ' + ' '.join(str(error).split())
    return reading


def settings_text(first, last=None):
    """"model・effort", "model・low→high" when two verified readings differ, with 未查證 when
    the latest reading is not verified."""
    first, last = first or last, last or first
    if not last:
        return ''
    parts = []
    for field in ('model', 'effort'):
        value = last.get(field) or '?'
        if (first is not last and first.get('verified') and last.get('verified')
                and first.get(field) != last.get(field)):
            value = f'{first.get(field) or "?"}→{value}'
        parts.append(value)
    text = '・'.join(parts) if any(last.get(field) for field in ('model', 'effort')) else ''
    if not last.get('verified'):
        text = f'{text}（{UNVERIFIED}）' if text else UNVERIFIED
    return text


def row_settings_text(item):
    actual = item.get('actual') or {}
    return settings_text(actual.get('bind'), actual.get('done')) if actual else ''


def settings_changes(first, last):
    """{field: [at bind, at done]} for the fields that differ between two readings."""
    return {field: [first.get(field), last.get(field)]
            for field in ('client', 'model', 'effort', 'verified')
            if first.get(field) != last.get(field)}


# ---- commands -------------------------------------------------------------------------

def cmd_init(args):
    store = Store(args.ledger)
    workspace = Path(args.workspace)
    if not workspace.is_absolute() or not workspace.is_dir():
        raise Failure(f'--workspace must be an existing absolute directory: {workspace}')
    with locked(store, exclusive=True):
        existing = [p for p in (store.path, store.seal, store.journal) if p.exists()]
        if existing:
            raise Failure(f'ledger already exists ({existing[0]}); init never overwrites it')
        at = stamp(now())
        doc = {'version': VERSION, 'workspace': str(workspace),
               'integration_branch': args.integration_branch, 'orchestrator': args.orchestrator,
               'created_at': at, 'updated_at': at, 'next_id': 1, 'items': [],
               'qa_coverage': True,  # ledgers made before this rule lack it and skip the rule
               'problem_gates': True,  # likewise: done needs findings or a review (#549)
               'history': [{'at': at, 'by': actor(args), 'action': 'init', 'reason': None}]}
        save(store, doc, None, {'at': at, 'by': actor(args), 'action': 'init', 'item': None,
                                'reason': None})
    print(store.path)


def check_round(path):
    """Refuse a `<session>-r<N>.json` ledger that is not the round ledger its session record
    (`.lat/sessions/<session>.json` beside `.lat/ledgers/`) names."""
    path = Path(path)
    name = ROUND_LEDGER.fullmatch(path.name)
    if not name:
        return
    try:
        record = json.loads((path.parent.parent / 'sessions' / f'{name[1]}.json').read_text())
        current = record['ledger_path']
        if not isinstance(current, str) or not current:
            return
    except (OSError, ValueError, KeyError, TypeError):
        return
    if Path(current).resolve() != path.resolve():
        raise Failure(f'{path} is not this round\'s ledger; the session record names {current}. '
                      'Add the row there, or pass --old-round to add it to this older round '
                      'on purpose')


def refuse_tiny_beside_full_impl(doc, keys, default_repo):
    """The mark covers the whole ticket and the tiny check measures from the base commit of its
    first impl row with a card, so a full implementation row would put all its work into the
    count. Any non-tiny impl row refuses, whatever its status."""
    for row in doc['items']:
        if row['stage'] == 'impl' and not row.get('tiny') \
                and set(keys) & set(ticket_keys(row['ticket'], default_repo)):
            raise Failure(f'{", ".join(keys)} already has a full implementation (impl row '
                          f'{row["id"]}), so it cannot take a tiny-lane row: the tiny check '
                          'would count that implementation too. Open a follow-up ticket for the '
                          'small change, or dispatch it on this ticket in the normal flow '
                          '(without --tiny); nothing written')


def cmd_add(args):
    if not args.old_round:
        check_round(args.ledger)
    kinds = kinds_of(args.evidence)
    ticket = required_text('--ticket', args.ticket)
    if args.tiny or args.no_feature or args.no_format_change:
        if not (args.tiny and args.no_feature and args.no_format_change):
            raise Failure('the tiny lane needs --tiny with both declarations, --no-feature and '
                          '--no-format-change; nothing written')
        refs = ticket_refs(ticket)
        if len(refs) != 1 or not next(iter(refs))[1].startswith('#'):
            raise Failure(f'the tiny lane covers exactly one numbered ticket; --ticket {ticket!r} '
                          'names another set, so dispatch it in the normal flow; nothing written')
    title = args.title.strip() if args.title and args.title.strip() else None
    ignore_deadline(args)
    repo = None
    if args.repo:
        repo, problem = check_repo(args.repo)
        if problem:
            raise Failure(problem)
    # The tracker is read outside the lock, and only for tickets never asked before.
    before = read_only(args)
    keys = ticket_keys(ticket, tracker_repo(before['workspace']))
    fetched = {} if title else fetch_titles(
        [key for key in keys if key not in before.get('titles', {})])
    with transaction(args, 'add') as doc:
        titles = doc.setdefault('titles', {})
        for key in keys:
            if title:
                titles[key] = title
            elif key in fetched and key not in titles:
                titles[key] = fetched[key]
        known = {item['id'] for item in doc['items']}
        deps = item_ids(args.depends) if args.depends else []
        missing = [d for d in deps + ([args.follows] if args.follows else []) if d not in known]
        if missing:
            raise Failure(f'unknown item(s): {", ".join(map(str, missing))}')
        at = now()
        item = {'id': doc['next_id'], 'ticket': ticket, 'stage': args.stage, 'agent': None,
                'card': None, 'branch': args.branch, 'repo': repo, 'status': 'unassigned',
                'depends_on': deps, 'follows': args.follows, 'assigned_at': None,
                'started_at': None, 'estimate': None, 'deadline': None,
                'evidence_kinds': kinds, 'evidence': {}, 'progress': None,
                'blocked_reason': None, 'blocked_from': None, 'cancel_reason': None,
                'history': []}
        default_repo = tracker_repo(doc['workspace'])
        same = [row for row in doc['items']
                if ticket_keys(row['ticket'], default_repo) == keys]
        if args.tiny:
            refuse_tiny_beside_full_impl(doc, keys, default_repo)
        mark = ({'declared': TINY_DECLARED, 'by': actor(args), 'at': stamp(at)} if args.tiny
                else next((row['tiny'] for row in same if row.get('tiny')), None))
        if mark:
            item['tiny'] = mark
        doc['next_id'] += 1
        doc['items'].append(item)
        item['history'].append({'at': stamp(at), 'by': actor(args), 'action': 'add',
                                'changes': {'status': [None, 'unassigned']}, 'reason': None})
        for row in same if args.tiny else []:
            record(args, row, 'tiny', {'tiny': mark}, 'its ticket was marked tiny')
        sync_cancelled_dependencies(args, doc, item, 'depends on a cancelled item')
        sync_parked_dependencies(args, doc)
    print(item['id'])


def cmd_assign(args):
    agent = required_text('--agent', args.agent)
    card = required_text('--card', args.card)
    ignore_deadline(args)
    reading = read_settings(agent, card, args.native)  # HCOM is asked outside the lock
    with transaction(args, 'assign', args.id) as doc:
        item = find(doc, args.id)
        require_status(item, ('unassigned',), 'assign')
        record(args, item, 'assign', {'status': 'assigned', 'agent': agent, 'card': card,
                                      'assigned_at': stamp(now())})
        item['actual'] = {'bind': reading}


def cmd_start(args):
    with transaction(args, 'start', args.id) as doc:
        item = find(doc, args.id)
        require_status(item, ('assigned',), 'start')
        at = now()
        estimate = stamp(parse_time(args.eta, at))
        record(args, item, 'start', {'status': 'in_progress', 'started_at': stamp(at),
                                     'estimate': estimate, 'deadline': deadline_for(estimate)})


def cmd_update(args):
    reason = args.reason.strip() if args.reason else None
    ignore_deadline(args)
    if (args.eta or args.depends is not None) and not reason:
        raise Failure('--reason is required when changing --eta or --depends')
    if not any((args.eta, args.progress, args.card, args.branch, args.repo,
                args.merged_into, args.depends is not None)):
        raise Failure('nothing to update; give --eta, --progress, --card, --branch, '
                      '--repo, --merged-into or --depends')
    with transaction(args, 'update', args.id, reason) as doc:
        item = find(doc, args.id)
        if args.eta or args.progress:
            if item['status'] == 'done':
                raise Failure(f'item {item["id"]} is done; to note a later change or replace '
                              'its evidence, use amend')
            require_status(item, OPEN, 'update')
        elif args.depends is not None:
            require_status(item, ('unassigned', 'parked') + OPEN, 'update --depends')
        at = now()
        changes = {}
        if args.eta:
            if item['status'] != 'in_progress':
                raise Failure(f'item {item["id"]} is {item["status"]}; --eta needs in_progress')
            changes['estimate'] = stamp(parse_time(args.eta, at))
            changes['deadline'] = deadline_for(changes['estimate'])
        if args.progress:
            changes['progress'] = args.progress.strip()
        if args.card:
            changes['card'] = args.card
        if args.branch:
            changes['branch'] = args.branch
        if args.repo:
            changes['repo'], problem = check_repo(args.repo)
            if problem:
                raise Failure(problem)
        if args.merged_into:
            changes.update(point_at_merge_target(doc, item, args.merged_into))
        if args.depends is not None:
            deps = item_ids(args.depends)
            known = {other['id'] for other in doc['items']}
            if any(d not in known or d == item['id'] for d in deps):
                raise Failure(f'--depends names an unknown item or the item itself: {args.depends}')
            changes['depends_on'] = deps
        record(args, item, 'update', changes, reason)
        if args.depends is not None:
            sync_cancelled_dependencies(args, doc, item, 'dependencies changed')
            sync_parked_dependencies(args, doc)


def cmd_block(args):
    reason = required_text('--reason', args.reason)
    with transaction(args, 'block', args.id, reason) as doc:
        item = find(doc, args.id)
        require_status(item, ('unassigned', 'assigned', 'in_progress'), 'block')
        record(args, item, 'block', {'status': 'blocked', 'blocked_from': item['status'],
                                     'blocked_reason': reason}, reason)


def cmd_unblock(args):
    with transaction(args, 'unblock', args.id, args.reason) as doc:
        item = find(doc, args.id)
        require_status(item, ('blocked',), 'unblock')
        cancelled = [d for d in item['depends_on'] if find(doc, d)['status'] == 'cancelled']
        if cancelled:
            raise Failure(f'item {item["id"]} still depends on cancelled item(s) '
                          f'{", ".join(map(str, cancelled))}; change them with update --depends')
        # The deadline follows the current estimate again (older ledgers stored a hand-set one).
        record(args, item, 'unblock', {'status': item['blocked_from'], 'blocked_from': None,
                                       'blocked_reason': None,
                                       'deadline': deadline_for(item['estimate'])}, args.reason)


def cmd_done(args):
    given = {'commit': args.commit or [], 'gate': args.gate or [], 'file': args.file or []}
    before = find(read_only(args), args.id)
    reading = done_reading(before)  # HCOM and suite-gate are asked outside the lock
    done_at = now()
    tests = test_figures(before, done_at)
    with transaction(args, 'done', args.id) as doc:
        item = find(doc, args.id)
        require_status(item, ('assigned', 'in_progress'), 'done')
        if (item['agent'], item.get('card')) != (before['agent'], before.get('card')):
            raise Failure(f'item {item["id"]} was reassigned meanwhile; rerun done')
        changes = {'status': 'done'}
        if args.repo:
            repo, problem = check_repo(args.repo)
            if problem:
                raise Failure(f'item {item["id"]} not closed:\n  - {problem}')
            changes['repo'] = repo
        problems = [f'{kind} evidence is required for this item' for kind in
                    item['evidence_kinds'] if not given[kind]]
        problems += [f'{kind} evidence was not declared for this item' for kind in KINDS
                     if given[kind] and kind not in item['evidence_kinds']]
        resolved, failed = verify(doc, {**item, **changes}, {kind: given[kind]
                                                              for kind in item['evidence_kinds']})
        problems += failed
        if doc.get('problem_gates') or args.no_findings:
            gate = done_gate_problem(doc, item, args.no_findings, read_problems(doc),
                                     str(Path(args.ledger)))
            if gate:
                problems.append(gate)
        if args.no_findings:
            changes['no_findings'] = True
        if problems:
            raise Failure(f'item {item["id"]} not closed:\n' +
                          '\n'.join(f'  - {problem}' for problem in problems))
        changes['evidence'] = resolved
        repo = changes.get('repo') or item.get('repo')
        if repo:
            changes['main_checkout'] = owning_checkout(repo)
        changes['done_at'] = stamp(done_at)
        changes['change_size'] = change_size(doc, {**item, **changes}, resolved.get('commit'))
        changes['tests'] = tests
        record(args, item, 'done', changes)
        record_done_settings(args, item, reading)
    update_card(item, resolved)
    print(f'item {item["id"]} closed')


def done_reading(item):
    """The row's agent read again for done (a native agent stays native); None when the row
    has no agent, which done refuses anyway."""
    if not item.get('agent'):
        return None
    bind = (item.get('actual') or {}).get('bind')
    return read_settings(item['agent'], item.get('card'), bool(bind and bind.get('native')))


def record_done_settings(args, item, reading):
    """Store the done reading; a difference from the bind reading goes into the row's
    history. Rows assigned before readings existed get only the done reading."""
    actual = item.get('actual') or {}
    bind = actual.get('bind')
    actual['done'] = reading
    item['actual'] = actual
    changes = settings_changes(bind, actual['done']) if bind else {}
    if changes:
        item['history'].append({'at': actual['done']['at'], 'by': actor(args),
                                'action': 'settings', 'changes': changes,
                                'reason': 'actual settings at done differ from those at bind'})


def cmd_amend(args):
    reason = required_text('--reason', args.reason)
    given = {'commit': args.commit or [], 'gate': args.gate or [], 'file': args.file or []}
    with transaction(args, 'amend', args.id, reason) as doc:
        item = find(doc, args.id)
        require_status(item, ('done',), 'amend')
        problems = [f'{kind} evidence was not declared for this item' for kind in KINDS
                    if given[kind] and kind not in item['evidence_kinds']]
        resolved, failed = verify(doc, item, given)
        problems += failed
        if problems:
            raise Failure(f'item {item["id"]} not amended:\n' +
                          '\n'.join(f'  - {problem}' for problem in problems))
        changes = {'progress': f'補記：{reason}', 'evidence': {**item['evidence'], **resolved}}
        if resolved.get('commit'):
            changes['change_size'] = change_size(doc, item, resolved['commit'])
        record(args, item, 'amend', changes, reason)
    if resolved.get('commit'):
        # Only the version changed: a card already marked merged stays merged.
        write_card_fields(item, {'deliverable commit': ', '.join(resolved['commit'])})
    print(f'item {item["id"]} amended')


# ---- computed figures ---------------------------------------------------------------------
#
# Stored at `done` so nobody rebuilds them from git and the gate records later:
#   done_at       when the row was closed.
#   change_size   changed files and lines by kind (code, test, doc, the review-size.py split) of
#                 `<card base commit>...<last commit>`; recomputed when `amend` replaces the
#                 commit. None without a commit, a card base commit, or a diff git can make.
#   tests         the row agent's suite-gate records started between the row's start and done:
#                 execution seconds (`duration_s`), each executed record's [start, end] (`spans`,
#                 from its start `time` and duration) and runs (one gate invocation, its in-run
#                 rerun included, counts once), plus reuses (invocations that reused an
#                 earlier result for some tests: no seconds). Time spent waiting for a slot is not recorded by
#                 suite-gate, so it is not counted. None when the records cannot be read.
# Rework rounds are counted when read (amends plus follow-on rows), so later ones show at once.

EXECUTED_KINDS = (None, 'affected')  # a record without a kind is a plain `suite-gate run`


def card_value(path, key):
    """A task card field's value (its first word), or None when missing, empty or 無."""
    if not path:
        return None
    try:
        text = Path(path).read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None
    for line in text.splitlines():
        match = CARD_FIELD.fullmatch(line.strip())
        if match and match.group(1).strip().lower() == key:
            words = match.group(2).split()
            return words[0] if words and words[0] != '無' else None
    return None


def change_size(doc, item, commits):
    """The row's change size against its card's base commit (see above), or None."""
    base = card_value(item.get('card'), 'base commit')
    if not commits or not base:
        return None
    commit = commits[-1]
    places = [item.get('repo') or doc['workspace'], *main_checkouts(doc, item)]
    for place in dict.fromkeys(places):
        try:
            raw = run_cli(['git', '-C', place, 'diff', '--numstat', '-z', '-M',
                           f'{base}...{commit}'], timeout=30)
        except ValueError:
            continue
        files, lines = review_size().measure(raw)
        return {'base': base, 'commit': commit,
                **{kind: {'files': files[kind], 'lines': lines[kind]} for kind in files}}
    print(f'lat-ledger: warning: no change size for item {item["id"]} (git diff {base}...'
          f'{commit[:12]} failed); it stays empty', file=sys.stderr)
    return None


def gate_records():
    """Every suite-gate record, read through `suite-gate.py status --json`."""
    output = run_cli([sys.executable, str(gate_script()), 'status', '--json', '--limit',
                      '100000000'], timeout=60, failure='suite-gate status failed')
    records = json.loads(output)['records']
    return [record for record in records if isinstance(record, dict)]


def record_time(record):
    try:
        value = datetime.fromisoformat(str(record.get('time')).replace('Z', '+00:00'))
    except ValueError:
        return None
    return value.astimezone(timezone.utc) if value.tzinfo else None


def test_figures(item, end):
    """The row agent's test execution between the row's start and `end` (see above), or None
    without an agent or start, or when the records cannot be read."""
    start = item.get('started_at') or item.get('assigned_at')
    if not item.get('agent') or not start:
        return None
    try:
        records = gate_records()
    except (ValueError, KeyError, TypeError) as error:
        print(f'lat-ledger: warning: no test figures for item {item["id"]} ({error}); '
              'they stay empty', file=sys.stderr)
        return None
    start, runs, reused, seconds, spans = loads_time(start), set(), set(), 0.0, []
    for index, record in enumerate(records):
        at = record_time(record)
        if record.get('agent') != item['agent'] or not at or not start <= at <= end:
            continue
        run = record.get('run_id') or f'record {index}'
        if record.get('kind') == 'reuse' or (
                record.get('kind') == 'affected-summary'
                and any(isinstance(group, dict) and group.get('reused')
                        for group in record.get('groups') or [])):
            # `affected` keeps the groups it reused only in its summary; other paths write a
            # `reuse` record. One invocation counts once either way.
            reused.add(run)
        elif record.get('kind') in EXECUTED_KINDS and isinstance(record.get('duration_s'),
                                                                 (int, float)):
            runs.add(run)
            seconds += record['duration_s']
            spans.append([stamp(at), stamp(at + timedelta(seconds=record['duration_s']))])
    return {'seconds': round(seconds, 1), 'runs': len(runs), 'reuses': len(reused),
            'queue_seconds': None, 'spans': sorted(spans)}


def rework_rounds(rows):
    """Amends of these rows plus the rows that follow on from another."""
    return sum(1 for row in rows for entry in row['history'] if entry.get('action') == 'amend') \
        + sum(1 for row in rows if row.get('follows'))


def seconds_text(total):
    total = int(total)
    if total < 60:
        return f'{total} 秒'
    if total < 3600:
        return f'{total // 60} 分 {total % 60} 秒'
    return minutes_text(total // 60)


def size_text(size):
    """`程式 3 檔 120 行、測試 1 檔 40 行`: the kinds with changes; empty without a size."""
    if not size:
        return ''
    parts = [f'{label} {size[kind]["files"]} 檔 {size[kind]["lines"]} 行'
             for kind, label in (('code', '程式'), ('test', '測試'), ('doc', '文件'))
             if size.get(kind, {}).get('files')]
    return '、'.join(parts) or '沒有差異'


def tests_text(tests):
    """`測試執行時間 3 分 20 秒（2 次）、沿用先前結果 1 次，排隊時間沒有紀錄`; empty without."""
    if not tests:
        return ''
    text = f'測試執行時間 {seconds_text(tests["seconds"])}（{tests["runs"]} 次）'
    if tests.get('reuses'):
        text += f'、沿用先前結果 {tests["reuses"]} 次'
    return text + '，排隊時間沒有紀錄'


def cmd_review_result(args):
    """Record one review of a row and a participant entry per reviewer with what that reviewer
    runs on, read now. A name HCOM does not list (a native sub-agent) is kept as given and read
    from the sub-agent transcripts of the --by agent, else unverified.
    A review either is --clean or names its findings, each of which
    becomes a review-stage problem in the project's problem log, found by the reviewers."""
    findings = [parse_finding(text) for text in args.finding or []]
    if args.clean == bool(findings):
        raise Failure('give either --clean or at least one --finding "<甲|乙|丙>:<one line>"; '
                      'nothing written')
    note = args.note.strip() if args.note and args.note.strip() else None
    acks = [required_text('--rerun-ack', ack).lower() for ack in args.rerun_ack or []]
    bad = [ack for ack in acks if not re.fullmatch(r'[0-9a-f]{12,64}', ack)]
    if bad:
        raise Failure(f'--rerun-ack {bad[0]}: give 12 to 64 hex characters of the gate record '
                      'fingerprint; nothing written')
    if acks and not note:
        raise Failure('--rerun-ack needs --note saying what the first failures were; nothing '
                      'written')
    tiny = (tiny_confirmation(args, read_only(args))
            if args.tiny_confirm or args.tiny_hints or args.handson else None)
    try:
        listed = [item for item in read_hcom_list(HCOM_LIST_ENV)
                  if isinstance(item.get('name'), str)]
    except ValueError as error:
        print(f'lat-ledger: warning: {error}; reviewers are kept as given, {UNVERIFIED}',
              file=sys.stderr)
        listed = []
    agents = {item['name'] for item in listed}
    # When HCOM launched each reviewer: the start of its review in the stage times.
    launched = {item['name']: stamp(datetime.fromtimestamp(item['created_at'], timezone.utc))
                for item in listed if isinstance(item.get('created_at'), (int, float))}
    reviewers = []
    for given in args.reviewer:
        given = required_text('--reviewer', given)
        try:
            name = resolve_agent_name(agents, given, required=False)
        except ValueError as error:
            raise Failure(f'--reviewer: {error}; nothing written') from None
        if name not in reviewers:
            reviewers.append(name)
    readings = {name: reviewer_reading(args, name, agents)  # outside the lock
                for name in reviewers}
    for name, reading in readings.items():
        if agents and name not in agents:
            how = 'read from a sub-agent transcript' if reading['verified'] else UNVERIFIED
            print(f'lat-ledger: warning: HCOM lists no agent {name}; kept as given, {how}',
                  file=sys.stderr)
    with transaction(args, 'review-result', args.row) as doc:
        item = find(doc, args.row)
        if item['status'] == 'cancelled':
            raise Failure(f'item {item["id"]} is cancelled; no review to record')
        ticket = finding_ticket(doc, item, args.ticket) if findings else None
        if args.final and item['stage'] != 'impl':
            raise Failure(f'--final is for implementation rows; item {item["id"]} is '
                          f'{item["stage"]}; nothing written')
        reviews = doc.setdefault('reviews', [])
        review = {'id': len(reviews) + 1, 'row': item['id'], 'at': stamp(now()),
                  'by': actor(args), 'result': 'findings' if findings else 'clean',
                  'reviewers': reviewers, 'note': note}
        if args.final:
            review['final'] = True
        if acks:
            review['rerun_acks'] = list(dict.fromkeys(acks))
        if tiny and tiny['handson']:
            problem = handson_recorder_problem(doc, item, actor(args), reviewers)
            if problem:
                raise Failure(f'{problem}. The reviewer records its own hands-on evidence: '
                              f'`lat-ledger.py review-result --row {item["id"]} --ledger '
                              f'{args.ledger} --by <reviewer name> --reviewer <reviewer name> '
                              '--clean --tiny-confirm --handson <absolute path>`. To '
                              'transcribe a review result, leave out --handson; nothing '
                              'written')
            tiny['handson_by'] = actor(args)
        if tiny:
            review['tiny'] = tiny
        if findings:
            # Written before the ledger is saved: a failed save leaves problems without their
            # review, never a review naming problems that are not there.
            review['problems'] = append_problems(doc, args, [
                {'ticket': ticket, 'stage': 'review', 'finder': ','.join(reviewers),
                 'level': level, 'text': text, 'caught': False, 'gate': None,
                 'row': item['id'], 'review': review['id']} for level, text in findings])
        reviews.append(review)
        for name in reviewers:
            reading = readings[name]
            doc.setdefault('participants', []).append({
                'stage': 'review', 'name': name, 'row': item['id'], 'review': review['id'],
                **{key: reading[key] for key in ('client', 'model', 'effort', 'verified',
                                                 'sources', 'at')},
                'launched_at': launched.get(name),
                **({'problem': reading['problem']} if 'problem' in reading else {})})
    print(f'review {review["id"]} of item {item["id"]} recorded: '
          + '; '.join(f'{p["name"]} {settings_text(p)}' for p in doc['participants']
                      if p['review'] == review['id'])
          + (f'; problems {", ".join(review["problems"])}' if findings else ''))


# ---- problem log ----------------------------------------------------------------------
# One append-only file per project (beside the ledgers in the shared .lat), written only here.
# A `record` line gives a problem its id; later `update` lines add a resolution or correct
# fields by that id. Reads collapse the lines by id, keeping each line as history, so every
# count is by problem id.

def problems_path(doc):
    return shared_lat_dir(doc['workspace']) / PROBLEMS_FILE


def parse_finding(text):
    level, sep, line = (text or '').partition(':')
    if not sep:
        level, sep, line = text.partition('：')
    if level.strip() not in LEVELS or not line.strip():
        raise Failure(f'--finding {text!r}: write it as "<甲|乙|丙>:<one line>"; nothing written')
    return level.strip(), one_line('--finding', line)


def one_line(label, text):
    text = required_text(label, text)
    if '\n' in text:
        raise Failure(f'{label} must be one line')
    return text


def read_problem_lines(path):
    try:
        raw = path.read_bytes().splitlines()
    except FileNotFoundError:
        return []
    lines = []
    for number, line in enumerate(raw, 1):
        try:
            entry = json.loads(line)
            if not isinstance(entry, dict) or not isinstance(entry.get('id'), str):
                raise ValueError('not a problem line')
            lines.append(entry)
        except (ValueError, UnicodeError):
            print(f'lat-ledger: warning: skipped unreadable line {number} of {path}',
                  file=sys.stderr)
    return lines


def collapse_problems(lines):
    """{id: problem} in recording order: the record line's fields with each update applied,
    the resolution of the latest update that gave one, and every line as history."""
    problems = {}
    for line in lines:
        if line.get('op') == 'record':
            if line['id'] in problems:
                continue  # an id is given once; a repeat would be a hand edit
            problem = {key: value for key, value in line.items() if key != 'op'}
            problem.update(resolution=None, history=[line])
            problems[line['id']] = problem
        elif line.get('op') == 'update' and line['id'] in problems:
            problem = problems[line['id']]
            problem.update(line.get('changes') or {})
            if line.get('resolution'):
                problem['resolution'] = line['resolution']
            problem['history'].append(line)
    return problems


@contextmanager
def problem_log(doc, exclusive):
    path = problems_path(doc)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path.with_name(path.name + '.lock'), 'a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield path


def read_problems(doc):
    """The project's problems, collapsed; empty when its log does not exist yet."""
    if not problems_path(doc).exists():
        return {}
    with problem_log(doc, exclusive=False) as path:
        return collapse_problems(read_problem_lines(path))


def write_problem_lines(path, lines):
    data = ''.join(json.dumps(line, ensure_ascii=False) + '\n' for line in lines)
    with open(path, 'a+b') as stream:
        if stream.tell():
            stream.seek(-1, os.SEEK_END)
            if stream.read(1) != b'\n':
                data = '\n' + data  # an interrupted append left a partial line; end it
        stream.write(data.encode('utf-8'))
        stream.flush()
        os.fsync(stream.fileno())


def candidate_number(doc, ticket):
    """Which candidate of the ticket a problem is found on: one per delivery of its impl rows
    (a done, or an amend that replaced the commit), plus the one an open impl row is making.
    None when the ticket has no impl row in this ledger."""
    default_repo = tracker_repo(doc['workspace'])
    rows = [item for item in doc['items'] if item['stage'] == 'impl'
            and ticket in ticket_keys(item['ticket'], default_repo)]
    if not rows:
        return None
    deliveries = sum(1 for row in rows for entry in row['history']
                     if entry.get('action') == 'done' or (
                         entry.get('action') == 'amend'
                         and 'commit' in ((entry.get('changes') or {}).get('evidence') or
                                          [{}, {}])[1]
                         and (entry['changes']['evidence'][0] or {}).get('commit')
                         != entry['changes']['evidence'][1].get('commit')))
    return max(1, deliveries + any(row['status'] in OPEN for row in rows))


def append_problems(doc, args, entries):
    """Give each entry the next id and append it as a record line; returns the ids."""
    at = stamp(now())
    with problem_log(doc, exclusive=True) as path:
        known = {line['id'] for line in read_problem_lines(path) if line.get('op') == 'record'}
        number = max((int(key[1:]) for key in known if re.fullmatch(r'P\d+', key)), default=0)
        lines = []
        for entry in entries:
            number += 1
            lines.append({'op': 'record', 'id': f'P{number}', 'at': at, 'by': actor(args),
                          'ledger': str(Path(args.ledger)), **entry,
                          'candidate': candidate_number(doc, entry['ticket'])})
        write_problem_lines(path, lines)
    return [line['id'] for line in lines]


def finding_ticket(doc, item, given):
    """The one canonical ticket a problem found on this row belongs to."""
    keys = ticket_keys(item['ticket'], tracker_repo(doc['workspace']))
    if given:
        wanted = ticket_keys(given, tracker_repo(doc['workspace']))
        if len(wanted) != 1 or wanted[0] not in keys:
            raise Failure(f'--ticket {given}: item {item["id"]} covers {", ".join(keys)}; '
                          'name one of them')
        return wanted[0]
    if len(keys) > 1:
        raise Failure(f'item {item["id"]} covers {", ".join(keys)}; say which ticket the '
                      'problem belongs to with --ticket')
    return keys[0]


def ledger_tickets(doc):
    default_repo = tracker_repo(doc['workspace'])
    return {key for item in doc['items'] for key in ticket_keys(item['ticket'], default_repo)}


def problem_ticket(doc, given, stage, row):
    """The canonical ticket for `problem`: the row's (one of them with --ticket); else a ticket
    of this ledger, or for a problem found after merging any ticket of the project or 不明."""
    if row is not None:
        return finding_ticket(doc, row, given)
    given = required_text('--ticket', given)
    if given == UNKNOWN_TICKET:
        if stage not in LATE_STAGES:
            raise Failure(f'--ticket {UNKNOWN_TICKET} is only for problems found after merging '
                          f'({", ".join(LATE_STAGES)})')
        return given
    keys = ticket_keys(given, tracker_repo(doc['workspace']))
    if len(keys) != 1:
        raise Failure(f'--ticket {given}: name exactly one ticket')
    if stage not in LATE_STAGES and keys[0] not in ledger_tickets(doc):
        raise Failure(f'--ticket {given}: no row of this ledger covers {keys[0]}')
    return keys[0]


def caught_gate(doc, value):
    """(True, full fingerprint) for --caught, (False, None) without it."""
    if value is None:
        return False, None
    full, problem = verify_gate(doc, required_text('--caught', value), acks=[value])
    if problem:
        raise Failure(f'--caught: {problem}; nothing written')
    return True, full


def cmd_problem(args):
    """Record one problem: which ticket, the stage it was found in, who found it, its level and
    one line; with --caught, the gate record of the test run that caught it."""
    doc = read_only(args)
    if args.stage == 'review':
        raise Failure('review findings are recorded with review-result --row <impl row> '
                      '--reviewer <name> --finding "<level>:<one line>"; nothing written')
    if args.stage in LATE_STAGES and doc.get('orchestrator') and not same_controller(
            doc['orchestrator'], actor(args)):
        raise Failure(f'problems found after merging are recorded by the orchestrator '
                      f'{doc["orchestrator"]}; nothing written')
    row = find(doc, args.row) if args.row is not None else None
    ticket = problem_ticket(doc, args.ticket, args.stage, row)
    caught, gate = caught_gate(doc, args.caught)
    entry = {'ticket': ticket, 'stage': args.stage,
             'finder': one_line('--finder', args.finder) if args.finder else actor(args),
             'level': args.level, 'text': one_line('--text', args.text), 'caught': caught,
             'gate': gate, 'row': row['id'] if row else None, 'review': None}
    [problem_id] = append_problems(doc, args, [entry])
    print(problem_id)


def resolution_of(args, doc):
    if args.fixed:
        repo = args.repo or doc['workspace']
        try:
            sha = run_cli(['git', '-C', repo, 'rev-parse', '--verify', '--quiet',
                           f'{args.fixed}^{{commit}}'], timeout=30).strip()
        except ValueError:
            raise Failure(f'--fixed {args.fixed}: no such commit in {repo}; give the repo it '
                          'is in with --repo') from None
        return {'kind': 'fixed', 'commit': sha}
    if args.known_limit:
        return {'kind': 'known-limit'}
    if args.wontfix:
        return {'kind': 'wontfix', 'reason': one_line('--wontfix', args.wontfix)}
    if args.new_ticket:
        keys = ticket_keys(args.new_ticket, tracker_repo(doc['workspace']))
        if len(keys) != 1 or not keys[0].rpartition('#')[2].isdigit():
            raise Failure(f'--new-ticket {args.new_ticket}: name one numbered ticket')
        return {'kind': 'new-ticket', 'ticket': keys[0]}
    return None


def cmd_problem_update(args):
    """Add a resolution to a problem, or correct its fields (with --reason), by its id."""
    doc = read_only(args)
    problem_id = args.problem if args.problem.startswith('P') else f'P{args.problem}'
    resolution = resolution_of(args, doc)
    changes = {}
    if args.level:
        changes['level'] = args.level
    if args.text:
        changes['text'] = one_line('--text', args.text)
    if args.finder:
        changes['finder'] = one_line('--finder', args.finder)
    if args.stage:
        changes['stage'] = args.stage
    if args.caught:
        changes['caught'], changes['gate'] = caught_gate(doc, args.caught)
    if not resolution and not changes and not args.ticket:
        raise Failure('nothing to record; give a resolution (--fixed, --known-limit, '
                      '--wontfix, --new-ticket) or a correction (--level, --text, --finder, '
                      '--stage, --ticket, --caught)')
    reason = args.reason.strip() if args.reason and args.reason.strip() else None
    with problem_log(doc, exclusive=True) as path:
        problems = collapse_problems(read_problem_lines(path))
        if problem_id not in problems:
            raise Failure(f'no problem {problem_id} in {path}')
        problem = problems[problem_id]
        if args.ticket:
            changes['ticket'] = problem_ticket(doc, args.ticket, changes.get('stage',
                                                                             problem['stage']),
                                               None)
        if changes and not reason:
            raise Failure('a correction needs --reason saying what was wrong; nothing written')
        stage = changes.get('stage', problem['stage'])
        if (stage == 'review') != (problem['stage'] == 'review'):
            raise Failure('review findings stay review findings: they belong to a review '
                          'result; nothing written')
        if stage in LATE_STAGES and changes.get('stage') and doc.get('orchestrator') and \
                not same_controller(doc['orchestrator'], actor(args)):
            raise Failure(f'problems found after merging are recorded by the orchestrator '
                          f'{doc["orchestrator"]}; nothing written')
        if changes.get('ticket', problem['ticket']) == UNKNOWN_TICKET and stage not in LATE_STAGES:
            raise Failure(f'{UNKNOWN_TICKET} is only for problems found after merging')
        line = {'op': 'update', 'id': problem_id, 'at': stamp(now()), 'by': actor(args),
                'resolution': resolution, 'changes': changes, 'reason': reason}
        write_problem_lines(path, [line])
    print(f'problem {problem_id} updated')


def problem_view(problem):
    """A problem as `problems` and `show --json` give it, with labels for display."""
    resolution = problem.get('resolution') or {}
    return {**problem, 'stage_label': PROBLEM_STAGES.get(problem['stage'], problem['stage']),
            'resolution_text': resolution_text(resolution)}


def resolution_text(resolution):
    kind = resolution.get('kind')
    if kind == 'fixed':
        return f'已修 {resolution["commit"][:12]}'
    if kind == 'known-limit':
        return '列為已知限制'
    if kind == 'wontfix':
        return f'不處理：{resolution.get("reason", "")}'
    if kind == 'new-ticket':
        return f'另開票 {resolution.get("ticket", "")}'
    return ''


def cmd_problems(args):
    """The project's problems, or one ticket's, collapsed to their current state."""
    doc = read_only(args)
    problems = [problem_view(p) for p in read_problems(doc).values()]
    if args.ticket:
        wanted = (args.ticket if args.ticket == UNKNOWN_TICKET
                  else ticket_keys(args.ticket, tracker_repo(doc['workspace'])))
        problems = [p for p in problems if p['ticket'] in wanted]
    if args.json:
        print(json.dumps(problems, ensure_ascii=False, indent=1))
        return 0
    if not problems:
        print('沒有記下的問題')
        return 0
    print('| 編號 | 票 | 發現階段 | 發現者 | 級別 | 內容 | 測試抓到 | 處理 | 候選 |')
    print('|---|---|---|---|---|---|---|---|---|')
    for p in problems:
        print('| ' + ' | '.join(cell(value) for value in (
            p['id'], p['ticket'], p['stage_label'], p['finder'], p['level'], p['text'],
            ('是 ' + p['gate'][:12]) if p['caught'] else '否', p['resolution_text'],
            p.get('candidate'))) + ' |')
    return 0


def done_gate_problem(doc, item, no_findings, problems, ledger):
    """Why a row of this ledger may not close yet for want of findings, or None. Only what was
    recorded in the row's current round counts: since its latest start (a reassign or a
    follow-on row starts a new one)."""
    since = item.get('started_at') or item.get('assigned_at')
    if item['stage'] == 'qa':
        keys = ticket_keys(item['ticket'], tracker_repo(doc['workspace']))
        # Recorded through this ledger on one of the row's tickets (as it reads now, after any
        # correction), and with --row on this row.
        own = [p['id'] for p in problems.values() if p['stage'] == 'qa'
               and p.get('ledger') == ledger and p['ticket'] in keys
               and p.get('row') in (None, item['id'])
               and same_controller(item['agent'] or '', p['by'])
               and (not since or p['at'] >= since)]
        if own and no_findings:
            return (f'--no-findings, but you recorded {", ".join(own)} for this round; drop '
                    '--no-findings')
        if own or no_findings:
            return None
        return ('record what this acceptance found, or say it found nothing: '
                f'`problem --row {item["id"]} --stage qa --level <甲|乙|丙> --text '
                '"<one line>"` for each problem (add --caught <gate fingerprint> when a test '
                'caught it), or close with --no-findings. Only problems this row\'s own agent '
                'recorded since its latest start count')
    if no_findings:
        return ('--no-findings is for acceptance (qa) rows; an implementation row needs a '
                'review result')
    if item['stage'] == 'impl' and not any(
            review.get('row') == item['id'] and (not since or review.get('at', '') >= since)
            for review in doc.get('reviews', [])):
        return ('record the review of this round first: `review-result --row '
                f'{item["id"]} --reviewer <name> --clean`, or with one --finding '
                '"<甲|乙|丙>:<one line>" per finding instead of --clean. A review recorded '
                'before the row\'s latest start does not count')
    return None


def review_size():
    """review-size.py as a module: the tiny-lane check lives there."""
    path = Path(__file__).resolve().parent / 'review-size.py'
    spec = importlib.util.spec_from_file_location('review_size', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def ticket_impl_agents(doc, item):
    """The agents of every impl row that covers any ticket of the item, also a row listing
    other tickets beside it, including those a reassign replaced."""
    default_repo = tracker_repo(doc['workspace'])
    keys = set(ticket_keys(item['ticket'], default_repo))
    agents = set()
    for row in doc['items']:
        if row['stage'] == 'impl' and keys & set(ticket_keys(row['ticket'], default_repo)):
            agents.add(row.get('agent'))
            for entry in row.get('history') or []:
                agents.update((entry.get('changes') or {}).get('agent') or [])
    return sorted(agent for agent in agents if isinstance(agent, str) and agent)


def handson_recorder_problem(doc, item, by, reviewers):
    """Why `by` may not record hands-on evidence for this review, or None: only a reviewer
    the review names, who is not an implementer of the ticket, counts (#840)."""
    if not by:
        return 'the hands-on evidence has no recorder (recorded before #840)'
    if by not in reviewers:
        return (f'{by} recorded the hands-on evidence but is not a reviewer this review names '
                f'({", ".join(reviewers) or "none"})')
    if any(same_controller(agent, by) for agent in ticket_impl_agents(doc, item)):
        return f'{by} implemented this ticket; the hands-on evidence must come from the reviewer'
    return None


def tiny_confirmation(args, doc):
    """The reviewer's four-limit confirmation for a tiny row, after running the tiny check on
    the row's work (its card's worktree, else its branch): refused when a hard limit fails, the
    orchestrator implemented the ticket, or the check shows hints --tiny-hints does not
    answer."""
    size = review_size()
    if not args.tiny_confirm:
        raise Failure('--tiny-hints, --handson: each goes with --tiny-confirm; nothing written')
    if not args.clean:
        raise Failure('--tiny-confirm needs --clean: a review with findings confirms nothing; '
                      'nothing written')
    item = find(doc, args.row)
    if not item.get('tiny'):
        raise Failure(f'item {item["id"]} is not on the tiny lane; nothing written')
    try:
        card = size.card_fields(item.get('card'))
        base = size.card_base(card, item.get('card'))
    except ValueError as error:
        raise Failure(f'{error}; nothing written') from None
    worktree = card.get('worktree', '')
    if worktree.startswith('/') and Path(worktree).is_dir():
        repo, head = worktree, 'HEAD'
    else:
        repo, head = item.get('repo') or doc['workspace'], item.get('branch') or card.get('branch')
    try:
        check = size.tiny_check(repo, base, head or 'HEAD', doc.get('integration_branch'))
    except ValueError as error:
        raise Failure(f'tiny check failed: {error}; nothing written') from None
    default_repo = tracker_repo(doc['workspace'])
    keys = ticket_keys(item['ticket'], default_repo)
    rows = [row for row in doc['items'] if ticket_keys(row['ticket'], default_repo) == keys]
    problems = check['problems'] + size.orchestrator_problems(rows, doc.get('orchestrator'))
    if problems:
        raise Failure('; '.join(problems) + f'; {size.NORMAL_FLOW}; nothing written')
    note = args.tiny_hints.strip() if args.tiny_hints else None
    if check['hints'] and not note:
        raise Failure('the tiny check shows hints the confirmation must address; say how each '
                      'was checked with --tiny-hints: ' + '; '.join(check['hints'])
                      + '; nothing written')
    handson = []
    for value in args.handson or []:
        path, problem = verify_file(value)
        if problem:
            raise Failure(f'--handson {problem}; nothing written')
        handson.append(path)
    return {'limits': ['one-ticket', 'code-lines', *TINY_DECLARED], 'base': check['base'],
            'commit': check['head'], 'content': check['content'],
            'code_added': check['code_added'], 'files': check['files'],
            'hints': check['hints'], 'hints_note': note, 'handson': handson}


def cmd_cancel(args):
    reason = required_text('--reason', args.reason)
    with transaction(args, 'cancel', args.id, reason) as doc:
        if doc.get('orchestrator') and not same_controller(doc['orchestrator'], actor(args)):
            raise Failure(f'only the orchestrator {doc["orchestrator"]} may cancel items')
        item = find(doc, args.id)
        require_status(item, ('unassigned',) + OPEN, 'cancel')
        record(args, item, 'cancel', {'status': 'cancelled', 'cancel_reason': reason}, reason)
        for other in doc['items']:
            if item['id'] in other['depends_on']:
                block_for_cancelled_dependency(args, other, f'item {item["id"]} was cancelled')


def unattended_grant(ledger):
    """The unattended grant now in effect for the round this ledger belongs to, read through
    lat-unattended.py (never parsed here); Failure unless one is."""
    name = ROUND_LEDGER.fullmatch(Path(ledger).name)
    ask = 'follow the current rules and ask the user'
    if not name:
        raise Failure(f'{ledger} is not a round ledger <session>-r<N>.json, so its unattended '
                      f'grant cannot be found; {ask}')
    workspace = json.loads(Path(ledger).read_text())['workspace']
    command = [sys.executable, str(UNATTENDED_SCRIPT), 'status', '--json', '--workspace',
               workspace, '--session-id', name[1]]
    try:
        status = json.loads(run_cli(command, timeout=60))
    except ValueError as error:
        raise Failure(f'cannot read the unattended grant ({error}); {ask}') from error
    if status.get('state') != 'active' or str(status.get('round')) != name[2]:
        raise Failure(f'no valid unattended grant for this round ({status.get("state_label")}); '
                      f'parking is only for unattended mode, {ask}')
    return status['version']['version']


def refresh_review(ledger):
    """A parked row is a review item (references/unattended.md「回顧」): rebuild the round's
    review right after park or unpark, not at the turn end; a failure only warns."""
    name = ROUND_LEDGER.fullmatch(Path(ledger).name)
    try:
        workspace = json.loads(Path(ledger).read_text())['workspace']
        run_cli([sys.executable, str(UNATTENDED_SCRIPT), 'review', 'update', '--json',
                 '--workspace', workspace, '--session-id', name[1]], timeout=60)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f'lat-ledger: the review was not updated ({error}); the next turn end retries',
              file=sys.stderr)


def park_row(args, row, reason, cause, grant, basis=None, question=None):
    changes = {'status': 'parked', 'parked_from': row['status'], 'parked_reason': reason,
               'parked_cause': cause, 'parked_grant': grant, 'parked_basis': basis}
    if question:
        changes['parked_question'] = question
    record(args, row, 'park', changes, reason)


def release_row(args, doc, row, reason):
    changes = {'status': row['parked_from'], 'parked_from': None, 'parked_reason': None,
               'parked_cause': None, 'parked_grant': None, 'parked_basis': None}
    if row.get('parked_question') is not None:
        changes['parked_question'] = None
    if row['parked_from'] == 'in_progress':
        changes['deadline'] = deadline_for(row['estimate'])
    record(args, row, 'unpark', changes, reason)
    sync_cancelled_dependencies(args, doc, row, 'dependencies checked after unparking')


def sync_parked_dependencies(args, doc, reason='dependencies changed'):
    """A row follows its dependencies: parked while any of them is parked (it names one as its
    cause), released once none is. A row parked by itself (no cause) is never released here."""
    changed = True
    while changed:
        changed = False
        for row in doc['items']:
            parked_deps = [dep for dep in row['depends_on']
                           if find(doc, dep)['status'] == 'parked']
            if row['status'] == 'parked':
                if row.get('parked_cause') is None:
                    continue
                if not parked_deps:
                    release_row(args, doc, row, reason)
                    changed = True
                elif row['parked_cause'] not in parked_deps:
                    record(args, row, 'park', {'parked_cause': parked_deps[0],
                                           'parked_reason': f'依賴的列 {parked_deps[0]} 已擱置'},
                       reason)
                    changed = True
            elif parked_deps and row['status'] in ('unassigned',) + OPEN:
                grant = find(doc, parked_deps[0])['parked_grant']
                park_row(args, row, f'依賴的列 {parked_deps[0]} 已擱置', parked_deps[0], grant)
                changed = True


def require_orchestrator(doc, args, what):
    if doc.get('orchestrator') and not same_controller(doc['orchestrator'], actor(args)):
        raise Failure(f'only the orchestrator {doc["orchestrator"]} may {what}')


BLOCKING_LEVELS = ('甲', '乙')  # a finding of these levels reopens a final candidate / is must-fix
REOPENS_BEFORE_STUCK = 2
SPEC_REVIEW_ROUNDS = 3


def blocking_reviews(doc, row, final_only):
    """The row's recorded reviews in order, each with whether it has a 甲 or 乙 finding. A
    review's findings are the problems that name it; the level is the problem's current one."""
    problems = read_problems(doc)  # the log is shared by every ledger: look up by problem id
    return [(review, any(problems.get(pid, {}).get('level') in BLOCKING_LEVELS
                         for pid in review.get('problems', [])))
            for review in doc.get('reviews', [])
            if review.get('row') == row['id'] and (review.get('final') or not final_only)]


def require_park_cause(doc, item, cause):
    """Refuse unless the ledger's own review records show the stated cause."""
    if cause == 'review-stuck':
        if item['stage'] != 'impl':
            raise Failure(f'--cause review-stuck is for an implementation row; item {item["id"]} '
                          f'is {item["stage"]}')
        reviews = blocking_reviews(doc, item, final_only=True)
        reopened = sum(blocking for _, blocking in reviews[:-1])
        if not (reviews and reviews[-1][1] and reopened >= REOPENS_BEFORE_STUCK):
            raise Failure(
                f'item {item["id"]} is not review-stuck: it needs {REOPENS_BEFORE_STUCK} earlier '
                'final-candidate reviews with a 甲 or 乙 finding (reopened) and then a further '
                f'final review with a 甲 or 乙 finding; the ledger has {len(reviews)} final '
                f'review(s), {reopened} reopening(s) before the latest, latest '
                f'{"has" if reviews and reviews[-1][1] else "has no"} 甲/乙. Record them with '
                '`review-result --final`')
    elif cause == 'spec-review-limit':
        if item['stage'] != 'spec-review':
            raise Failure(f'--cause spec-review-limit is for a Spec review row; item '
                          f'{item["id"]} is {item["stage"]}')
        reviews = blocking_reviews(doc, item, final_only=False)
        if len(reviews) < SPEC_REVIEW_ROUNDS or not reviews[SPEC_REVIEW_ROUNDS - 1][1]:
            raise Failure(
                f'item {item["id"]} has not hit the Spec review limit: it needs '
                f'{SPEC_REVIEW_ROUNDS} recorded review rounds with a must-fix (甲 or 乙) finding '
                f'in round {SPEC_REVIEW_ROUNDS}; the ledger has {len(reviews)} round(s)'
                + (f', round {SPEC_REVIEW_ROUNDS} has '
                   f'{"a" if reviews[SPEC_REVIEW_ROUNDS - 1][1] else "no"} must-fix'
                   if len(reviews) >= SPEC_REVIEW_ROUNDS else '')
                + '. Record each round with `review-result` on this row')


PANEL_SCRIPT = Path(__file__).resolve().parents[1] / 'herdr-panel' / 'lat_panel.py'
# A park question is a panel question the user sees (pending; an old parked record never
# reached the user); a human answer moves it to answered, approve to approved, and a help
# question's close to resolved.
ANSWERED_QUESTION = ('answered', 'approved', 'resolved')
PARK_QUESTION_BODY = {
    'review-stuck': 'the 甲/乙 findings the latest final review still has',
    'spec-review-limit': 'the must-fix (甲/乙) items still open after round 3'}


def question_record(doc, identifier):
    """The decision record ``identifier`` in the shared .lat, or Failure for a bad ID."""
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', identifier or ''):
        raise Failure(f'--question {identifier!r} is not a decision record ID')
    return shared_lat_dir(doc['workspace']) / 'decisions' / f'{identifier}.md'


def open_findings(doc, item):
    """`<id> <level> <text>` of the 甲/乙 problems the row's latest counted review has."""
    reviews = blocking_reviews(doc, item, final_only=item['stage'] == 'impl')
    if not reviews:
        return []
    problems = read_problems(doc)
    return [f'{pid} {problems[pid]["level"]} {problems[pid].get("text", "")}'.rstrip()
            for pid in reviews[-1][0].get('problems', [])
            if problems.get(pid, {}).get('level') in BLOCKING_LEVELS]


def require_park_question(args, doc, item):
    """The ID of the pending question that asks the user about this parked row (unattended
    mode asks like attended mode, references/unattended.md). Without one, Failure prints the
    `question ask` command to send it first."""
    if not args.question:
        findings = ''.join(f'\n  - {line}' for line in open_findings(doc, item))
        raise Failure(
            f'--cause {args.cause} also asks the user: send a question about item {item["id"]} '
            f'({item["ticket"]} {item["stage"]}) first, then rerun park with --question <ID>. '
            'Nothing was changed. Ask it with:\n'
            f'uv run --no-project python {PANEL_SCRIPT} question ask --id "<ID>" '
            f'--advisor "<參謀結論>" --blocked-work "{item["ticket"]} {item["stage"]}" '
            "<<'Q'\n## <題目>\n\n<背景，附 "
            f'{PARK_QUESTION_BODY[args.cause]}>\n\n- A. <選項>\n- B. <選項>\nQ\n'
            'and end the turn with DECIDE: <ID> r1. '
            + (f'Findings to attach:{findings}' if findings else
               'The ledger lists no open 甲/乙 problem for its latest review.'))
    path = question_record(doc, args.question)
    if not path.is_file():
        raise Failure(f'--question {args.question}: no decision record {path}; ask it with '
                      '`question ask` first. Nothing was changed.')
    status = read_decision_status(path)
    if status.error or status.status != 'pending':
        raise Failure(f'--question {args.question} is '
                      f'{status.error or status.status}, not a question waiting for the user; '
                      'ask a new one with `question ask`. Nothing was changed.')
    session = ROUND_LEDGER.fullmatch(Path(args.ledger).name)[1]
    if read_decision_session(path) != session:
        raise Failure(f'--question {args.question} belongs to session '
                      f'{read_decision_session(path)}, not this round\'s {session}. '
                      'Nothing was changed.')
    return args.question


def require_question_answered(doc, item):
    """Refuse to unpark a row whose park question has no human answer yet."""
    identifier = item.get('parked_question')
    if not identifier:
        return  # parked before parking asked the user (#661)
    path = question_record(doc, identifier)
    try:
        status = read_decision_status(path)
    except OSError as error:
        raise Failure(f'item {item["id"]} waits for question {identifier}, whose record cannot '
                      f'be read ({error}); it stays parked') from error
    if status.error or status.status not in ANSWERED_QUESTION:
        raise Failure(f'item {item["id"]} waits for the user\'s answer to question {identifier} '
                      f'(now {status.error or status.status}); record the answer with `question '
                      'record-chat` or the panel first, then unpark. Nothing was changed.')


def cmd_park(args):
    """Park a row that cannot go on (unattended mode only) and name the question that asks the
    user about it; rows depending on it follow."""
    reason = required_text('--reason', args.reason)
    with transaction(args, 'park', args.id, reason) as doc:
        require_orchestrator(doc, args, 'park items')
        item = find(doc, args.id)
        require_status(item, ('unassigned',) + OPEN, 'park')
        # Asked inside the lock, right before the write, so a grant that ended meanwhile counts.
        grant = unattended_grant(args.ledger)
        require_park_cause(doc, item, args.cause)
        question = require_park_question(args, doc, item)
        park_row(args, item, reason, None, grant, args.cause, question)
        sync_parked_dependencies(args, doc)
        parked = [row['id'] for row in doc['items'] if row['status'] == 'parked'
                  and row.get('parked_cause') is not None]
    print(f'item {item["id"]} parked' + (f'; dependents parked: {", ".join(map(str, parked))}'
                                         if parked else ''))
    refresh_review(args.ledger)


def cmd_unpark(args):
    """Return a parked row to the state it had; rows that followed it return too unless another
    parked row still holds them."""
    reason = required_text('--reason', args.reason)
    with transaction(args, 'unpark', args.id, reason) as doc:
        require_orchestrator(doc, args, 'unpark items')
        item = find(doc, args.id)
        require_status(item, ('parked',), 'unpark')
        if item.get('parked_cause') is not None:
            raise Failure(f'item {item["id"]} is parked because item {item["parked_cause"]} is; '
                          f'unpark item {item["parked_cause"]}')
        require_question_answered(doc, item)
        before = {row['id'] for row in doc['items'] if row['status'] == 'parked'}
        release_row(args, doc, item, reason)
        sync_parked_dependencies(args, doc, reason)
        released = sorted(before - {row['id'] for row in doc['items']
                                    if row['status'] == 'parked'} - {item['id']})
    print(f'item {item["id"]} unparked' + (f'; also {", ".join(map(str, released))}'
                                           if released else ''))
    refresh_review(args.ledger)


def cmd_tiny_off(args):
    """Take a ticket off the tiny lane (orchestrator only): the mark leaves every row of the
    item's ticket, each with a history entry, so later rows of it are ordinary again."""
    reason = required_text('--reason', args.reason)
    with transaction(args, 'tiny-off', args.id, reason) as doc:
        if doc.get('orchestrator') and not same_controller(doc['orchestrator'], actor(args)):
            raise Failure(f'only the orchestrator {doc["orchestrator"]} may take a ticket off '
                          'the tiny lane')
        item = find(doc, args.id)
        default_repo = tracker_repo(doc['workspace'])
        keys = ticket_keys(item['ticket'], default_repo)
        rows = [row for row in doc['items'] if row.get('tiny')
                and ticket_keys(row['ticket'], default_repo) == keys]
        if not rows:
            raise Failure(f'item {item["id"]}: its ticket is not on the tiny lane')
        for row in rows:
            record(args, row, 'tiny-off', {'tiny': None}, reason)
            del row['tiny']
    print(f'{", ".join(keys)} is off the tiny lane: rows {", ".join(str(r["id"]) for r in rows)}')


def cmd_reassign(args):
    agent = required_text('--agent', args.agent)
    reason = required_text('--reason', args.reason)
    reading = read_settings(agent, args.card or find(read_only(args), args.id)['card'],
                            args.native)  # HCOM is asked outside the lock
    with transaction(args, 'reassign', args.id, reason) as doc:
        item = find(doc, args.id)
        require_status(item, OPEN, 'reassign')
        if not item['agent']:
            raise Failure(f'item {item["id"]} was never assigned; use assign')
        changes = {'agent': agent, 'assigned_at': stamp(now()), 'started_at': None,
                   'estimate': None, 'deadline': None}
        if args.card:
            changes['card'] = args.card
        if item['status'] == 'blocked':
            changes['blocked_from'] = 'assigned'
        else:
            changes['status'] = 'assigned'
        record(args, item, 'reassign', changes, reason)
        item['actual'] = {'bind': reading}


def ready(doc):
    done = {item['id'] for item in doc['items'] if item['status'] == 'done'}
    return [item for item in doc['items'] if item['status'] == 'unassigned'
            and all(dep in done for dep in item['depends_on'])]


def cmd_next(args):
    items = ready(read_only(args))
    if args.json:
        print(json.dumps([{'id': i['id'], 'ticket': i['ticket'], 'stage': i['stage']}
                          for i in items], ensure_ascii=False, indent=1))
    elif not items:
        print('nothing ready to dispatch')
    else:
        for item in items:
            print(f'{item["id"]}\t{item["ticket"]}\t{item["stage"]}')
    return 0


def ticket_refs(text):
    """The ticket references in a ticket field (it may list several, split by commas or
    spaces), as (repo, "#N"); repo is None for a bare #N or bare number, which matches only
    another bare one. Text that is no reference counts as one reference of its own."""
    found = set()
    for token in re.split(r'[\s,;、]+', text.strip()):
        match = re.fullmatch(r'(?:([\w.-]+/[\w.-]+))?#?(\d+)', token)
        if match:
            found.add((match.group(1), '#' + match.group(2)))
    return found or {(None, text.strip())}


# ---- ticket layer ---------------------------------------------------------------------

def ticket_keys(text, default_repo):
    """The canonical tickets a ticket field names, in a stable order: `owner/repo#N`, where a
    bare number belongs to `default_repo` (this project's tracker; it stays `#N` without
    one), and a text item is its own ticket keyed by its text."""
    keys = set()
    for repo, ref in ticket_refs(text):
        if not ref.startswith('#'):
            keys.add(ref)
        else:
            keys.add(f'{repo or default_repo or ""}{ref}')
    return sorted(keys)


def fetch_titles(keys):
    """{key: issue title} for the `owner/repo#N` keys; a key the tracker could not answer
    maps to '' so it is not asked again. All reads share one time budget (kept well under
    lat-dispatch's limit for `add`); keys left when it runs out are skipped and asked by a
    later add. A failure only warns: a missing title never stops a row from being added."""
    titles, deadline = {}, time.monotonic() + TITLE_BUDGET_SECONDS
    for key in keys:
        match = QUALIFIED_TICKET.fullmatch(key)
        if not match:
            continue
        left = deadline - time.monotonic()
        if left < 1:
            print(f'lat-ledger: warning: no time left to read the title of {key}; '
                  'a later add tries again', file=sys.stderr)
            continue
        try:
            title = read_issue(match[1], int(match[2]),
                               timeout=min(TITLE_TIMEOUT_SECONDS, left)).get('title')
            if not isinstance(title, str) or not title.strip():
                raise ValueError('the issue has no title')
        except ValueError as error:
            detail = ' '.join(str(error).split())
            print(f'lat-ledger: warning: no title for {key} ({detail}); it stays empty',
                  file=sys.stderr)
            title = ''
        titles[key] = title.strip()
    return titles


def closed_at(item):
    """When the row was last closed (done or cancelled), from its history; None if open."""
    if item['status'] not in ('done', 'cancelled'):
        return None
    action = 'done' if item['status'] == 'done' else 'cancel'
    return next((entry['at'] for entry in reversed(item['history'])
                 if entry.get('action') == action), None)


def first_assigned(item):
    """When the row was first given to an agent (a reassign rewrites assigned_at)."""
    return next((entry['at'] for entry in item['history'] if entry.get('action') == 'assign'),
                item.get('assigned_at') or item.get('started_at'))


def last_deploy_commit(workspace):
    """(whether the project of this checkout has a successful full production deploy, the
    latest one's commit)."""
    try:
        path = shared_lat_dir(workspace) / 'deploy-history.jsonl'
        lines = path.read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeError, ValueError):
        return False, None
    commit = None
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        # A partial deploy (lat-preauth record --partial) left other services older.
        if (isinstance(entry, dict) and entry.get('action') == DEPLOY_ACTION
                and entry.get('result') == 'succeeded' and entry.get('partial') is not True):
            commit = entry.get('commit') or commit
    return commit is not None, commit


class Lookups:
    """Git and deploy-history answers for one `show`, each worked out once: a row shared by
    several tickets, or many rows on one branch, cost one lookup. Never kept between runs,
    so merges and deploys show up at the next `show`."""

    def __init__(self, doc):
        self.doc = doc
        self.answers = {}

    def once(self, key, compute):
        if key not in self.answers:
            self.answers[key] = compute()
        return self.answers[key]

    def places(self, item):
        """Checkouts that may hold the row's commits, its own project's main checkout first."""
        return self.once(('places', item['id']), lambda: main_checkouts(self.doc, item))

    def branches(self, place):
        integration = self.doc.get('integration_branch')
        return self.once(('branches', place), lambda: (
            [integration] if integration and branch_exists(place, integration)
            else default_branches(place)))

    def reachable(self, place, sha, branches):
        return self.once(('reach', place, sha, tuple(branches)),
                         lambda: reachable(place, sha, branches))

    def merged_at(self, item):
        """The checkout whose integration branch (else default branch) holds every commit of
        the closed row, or None: the reachability check `check` uses."""
        commits = item['evidence'].get('commit') or []
        def find():
            for place in self.places(item):
                branches = self.branches(place)
                if branches and all(self.reachable(place, sha, branches) for sha in commits):
                    return place
            return None
        return self.once(('merged', item['id']), find)

    def deploy(self, place):
        """(whether that project has a successful production deploy, the latest commit)."""
        return self.once(('deploy', place), lambda: last_deploy_commit(place))

    def landed_at(self, item):
        """When every commit of the merged row had entered the branch (the latest), or None
        when the row is not merged or git cannot tell for one of them."""
        def find():
            place = self.merged_at(item)
            if not place:
                return None
            times = [self.once(('landed', place, sha), lambda sha=sha: landing_time(
                place, sha, self.branches(place))) for sha in item['evidence']['commit']]
            return max(times) if times and None not in times else None
        return self.once(('landed', item['id']), find)

    def deploys(self, place):
        return self.once(('deploys', place), lambda: deploy_entries(place))

    def deploy_carries(self, place, commit, sha):
        """Whether the deploy of `commit` carried `sha`. Asking git once per deploy per commit
        made an ended ledger with many tickets take over a thousand git runs (#691), so each
        commit asks once for every deploy that carries it; a deploy commit that is not a full
        commit ID keeps the one-by-one check."""
        tips = self.once(('deploy tips', place), lambda: existing_commits(
            place, [entry[0] for entry in self.deploys(place)]))
        key = commit.lower()
        if tips is None or not FULL_COMMIT.fullmatch(key):
            return self.reachable(place, sha, [commit])
        if key not in tips:
            return False  # not in the repo: nothing to be an ancestor of
        carried = self.once(('carried by', place, sha), lambda: carrying(place, sha, tips))
        return self.reachable(place, sha, [commit]) if carried is None else key in carried

    def decisions(self, default_repo):
        return self.once('decisions', lambda: read_decisions(self.doc['workspace'],
                                                             default_repo))


def landing_time(repo, sha, branches):
    """When `sha` entered one of `branches`: the committer time of the merge on the branch's
    first-parent line that brought it in. None when it came in by fast-forward or as a commit
    made on the branch (its own time is not when the branch moved to it), or git cannot tell."""
    for branch in branches:
        try:
            line = run_cli(['git', '-C', repo, 'rev-list', '--first-parent', f'{sha}..{branch}'],
                           timeout=30).split()
            after = set(run_cli(['git', '-C', repo, 'rev-list', '--ancestry-path',
                                 f'{sha}..{branch}'], timeout=30).split())
            landing = [commit for commit in line if commit in after]
            if not landing:
                continue
            parent = run_cli(['git', '-C', repo, 'rev-parse', f'{landing[-1]}^1'],
                             timeout=30).strip()
            if parent.startswith(sha) or sha.startswith(parent):
                return None
            return parse_time(run_cli(['git', '-C', repo, 'show', '-s', '--format=%cI',
                                       landing[-1]], timeout=30).strip(), None)
        except (ValueError, Failure):
            continue
    return None


def deploy_entries(workspace):
    """The project's successful full production deploys in order: (commit, time or None)."""
    try:
        lines = (shared_lat_dir(workspace) / 'deploy-history.jsonl').read_text(
            encoding='utf-8').splitlines()
    except (OSError, UnicodeError, ValueError):
        return []
    found = []
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if (isinstance(entry, dict) and entry.get('action') == DEPLOY_ACTION
                and entry.get('result') == 'succeeded' and entry.get('partial') is not True
                and entry.get('commit')):
            found.append((entry['commit'], optional_time(entry.get('at'))))
    return found


def optional_time(text):
    """An aware ISO 8601 time as UTC; None for anything else (never a guess at the zone)."""
    try:
        value = datetime.fromisoformat(str(text).replace('Z', '+00:00'))
    except ValueError:
        return None
    return value.astimezone(timezone.utc) if value.tzinfo else None


def read_decisions(workspace, default_repo):
    """The decision records whose blocked work names a ticket: id, the tickets, when the
    question was written to the panel (its first upsert in the panel journal; None for a
    question asked in chat), when the human answered (the time in the first answer heading;
    None when the heading carries only a date) and whether it is still pending."""
    lat = shared_lat_dir(workspace)
    asked = {}
    try:
        journal = (lat / 'panel-journal.jsonl').read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeError):
        journal = []
    for line in journal:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and entry.get('kind') == 'upsert' and isinstance(
                entry.get('upsert_question'), str):
            asked.setdefault(entry['upsert_question'], optional_time(entry.get('time')))
    found = []
    for path in sorted((lat / 'decisions').glob('*.md')):
        try:
            text = path.read_text(encoding='utf-8')
        except (OSError, UnicodeError):
            continue
        blocked = re.search(r'^- blocked work:(.*)$', text, re.MULTILINE)
        status = re.search(r'^- status:\s*(\S*)', text, re.MULTILINE)
        if not blocked:
            continue
        heading = re.search(r'^##\s*答覆（([^）\n]*)）', text, re.MULTILINE)
        moment = heading and re.search(
            r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})',
            heading.group(1))
        found.append({'id': path.stem, 'tickets': set(ticket_keys(blocked.group(1),
                                                                 default_repo)),
                      'asked': asked.get(path.stem),
                      'answered': optional_time(moment.group(0)) if moment else None,
                      'pending': bool(status) and status.group(1).lower() == 'pending'})
    return found


def rows_step(rows):
    """A row-made step: active while a row is open, pending while one waits to be assigned,
    done once one is done, skipped when every row was cancelled; None without rows."""
    statuses = {row['status'] for row in rows}
    if not statuses:
        return None
    if statuses & set(OPEN):
        return 'active'
    if statuses & {'unassigned', 'parked'}:
        return 'pending'
    return 'done' if 'done' in statuses else 'skipped'


def ticket_steps(lookups, rows, reviewed):
    """{step: state} for one ticket; `reviewed` holds the rows with a recorded review. Merge
    and deploy are checked in each row's own project (a row with --repo belongs to that repo's
    main checkout, others to the workspace)."""
    steps = {step: rows_step([r for r in rows if r['stage'] in stages])
             for step, stages in STEP_STAGES.items()}
    if steps['review'] is None and steps['impl'] is not None:
        # Reviewers have no rows: a recorded review result counts, else an implementer
        # closes only after review.
        if any(r['id'] in reviewed for r in rows if r['stage'] == 'impl'):
            steps['review'] = 'done'
        else:
            steps['review'] = 'done' if steps['impl'] == 'done' else 'pending'
    impl = [r for r in rows if r['stage'] == 'impl' and r['status'] != 'cancelled']
    delivered = [r for r in impl if r['status'] == 'done' and r['evidence'].get('commit')]
    merged = [lookups.merged_at(r) for r in delivered]
    if not delivered:
        # Nothing to merge yet, or a delivery without commits (nothing to merge at all).
        finished = impl and all(r['status'] == 'done' for r in impl)
        steps['merged'] = ('skipped' if finished else 'pending') if impl else None
    elif len(delivered) < len(impl) or None in merged:
        steps['merged'] = 'pending'
    else:
        steps['merged'] = 'done'
    projects = {lookups.places(r)[0] for r in rows} | {place for place in merged if place}
    if any(lookups.deploy(place)[0] for place in projects):
        steps['deployed'] = {None: None, 'skipped': 'skipped'}.get(steps['merged'],
                                                                   'pending')
        if steps['merged'] == 'done' and all(
                lookups.deploy(place)[0] and all(
                    lookups.reachable(place, sha, [lookups.deploy(place)[1]])
                    for sha in row['evidence']['commit'])
                for row, place in zip(delivered, merged)):
            steps['deployed'] = 'done'
    # A step no row reached is skipped once a later step has moved, or when no step ever
    # moved (a ticket of research or spec rows only); otherwise it is still to come.
    order = list(steps)
    moved = any(state in ('done', 'active') for state in steps.values())
    for index, step in enumerate(order):
        if steps[step] is None:
            later = any(steps[after] in ('done', 'active') for after in order[index + 1:])
            steps[step] = 'skipped' if later or not moved else 'pending'
    return steps


def ticket_state(rows, steps):
    statuses = {row['status'] for row in rows} - {'cancelled'}
    if not statuses:
        return 'cancelled'
    for status in ('parked', 'in_progress', 'blocked', 'assigned', 'unassigned'):
        if status in statuses:
            return status
    if steps.get('deployed') == 'done':
        return 'deployed'
    return 'merged' if steps['merged'] == 'done' else 'done'


def minutes_text(minutes):
    hours, rest = divmod(int(minutes), 60)
    return f'{hours} 小時 {rest} 分' if hours else f'{rest} 分'


def ticket_now(rows, state, steps, at):
    """What the ticket is doing: each open row's stage, agent, latest progress sentence,
    blocked reason and minutes past its estimate; else what is waiting, or the outcome."""
    parts = []
    for row in rows:
        if row['status'] not in OPEN:
            continue
        late = lateness(row, at).get('estimate')
        parts.append('・'.join(text for text in (
            f'{STAGES[row["stage"]]}{STATUSES[row["status"]]}', row['agent'],
            row['progress'] and f'「{row["progress"]}」',
            row['blocked_reason'] and f'受阻：{row["blocked_reason"]}',
            late and f'超過預計 {late} 分') if text))
    parts += [f'{STAGES[row["stage"]]}擱置：{row["parked_reason"]}' for row in rows
              if row['status'] == 'parked']
    if parts:
        return '／'.join(parts)
    waiting = [STAGES[row['stage']] for row in rows if row['status'] == 'unassigned']
    if waiting:
        return '待派：' + '、'.join(dict.fromkeys(waiting))
    if state == 'cancelled':
        reasons = [row['cancel_reason'] for row in rows if row['cancel_reason']]
        return '已取消' + (f'：{reasons[-1]}' if reasons else '')
    finished = [step for step, value in steps.items() if value == 'done']
    if state == 'done' and finished:
        return f'{STEPS[finished[-1]]}完成'  # e.g. only the QA draft so far
    return TICKET_STATES[state]


def ticket_settings(rows, participants):
    """What each stage of a ticket ran on: the readings of its rows and, for review, its
    reviewers' participant entries (never the implementer's reading)."""
    ids = {row['id'] for row in rows}
    stages = []
    for step, row_stages in STEP_STAGES.items():
        entries = [{'name': row['agent'], 'row': row['id'], 'source': 'row',
                    **{key: (row['actual'].get('done') or row['actual']['bind']).get(key)
                       for key in ('client', 'model', 'effort', 'verified')},
                    'text': row_settings_text(row)}
                   for row in rows if row['stage'] in row_stages and row.get('actual')]
        if step == 'review':
            entries += [{'name': entry['name'], 'row': entry['row'], 'source': 'review',
                         **{key: entry.get(key) for key in ('client', 'model', 'effort',
                                                            'verified')},
                         'text': settings_text(entry)}
                        for entry in participants if entry.get('row') in ids]
        if entries:
            stages.append({'step': step, 'label': STEPS[step], 'entries': entries,
                           'text': '、'.join(dict.fromkeys(e['text'] for e in entries))})
    return stages


def stage_counts(problems, stages):
    """One entry per problem stage in `stages` (in stage order): how many problems, by level,
    and how many a test caught. Counted by problem id."""
    entries = []
    for stage, label in PROBLEM_STAGES.items():
        if stage not in stages:
            continue
        found = [p for p in problems if p['stage'] == stage]
        levels = {level: sum(1 for p in found if p['level'] == level) for level in LEVELS}
        entries.append({'stage': stage, 'label': label, 'count': len(found), 'levels': levels,
                        'caught': sum(1 for p in found if p.get('caught')),
                        'severe': bool(levels['甲'] or levels['乙'])})
    return entries


def ticket_findings(problems, steps):
    """A ticket's problems per stage found: every stage with one, and 0 for review, acceptance
    and after deploy once that step is done (so 0 reads as looked and found nothing)."""
    stages = {p['stage'] for p in problems} | {
        stage for stage, step in ZERO_SHOWN.items() if steps.get(step) == 'done'}
    entries = stage_counts(problems, stages)
    for entry in entries:
        severe = '、'.join(f'{level} {entry["levels"][level]}' for level in ('甲', '乙')
                          if entry['levels'][level])
        entry['text'] = f'{entry["label"]} {entry["count"]}' + (f'（{severe}）' if severe else '')
    return {'stages': entries, 'text': '・'.join(entry['text'] for entry in entries),
            'severe': any(entry['severe'] for entry in entries),
            'problems': [problem['id'] for problem in problems]}


# ---- stage times -----------------------------------------------------------------------------
# Where each ticket's time went, worked out when read from what is already recorded (agents
# report nothing new). A segment's start or end that no source gives stays None and reads 不明;
# it is never filled in from another time. A segment still under way has no end, is marked
# running and counts its minutes to now.

SEGMENTS = {'draft': '草稿', 'impl': '實作', 'review': '審查', 'wait_impl': '等實作',
            'qa': 'QA 實測', 'wait_merge': '等合併', 'wait_deploy': '等上線',
            'wait_user': '等使用者'}
UNKNOWN_TIME = '不明'


def segment(key, start, end, running, at, **extra):
    minutes = None
    if start and (end or running):
        minutes = max(0, int(((end or at) - start).total_seconds() // 60))
    return {'key': key, 'label': SEGMENTS[key], 'start': start and stamp(start),
            'end': end and stamp(end), 'running': running, 'minutes': minutes, **extra}


def row_span(row):
    """(start, end, running) of a row's work, from its first start to its close (done or
    cancel); None for a row never started. A closed row without a close entry has no end."""
    start = next((entry['at'] for entry in row['history'] if entry.get('action') == 'start'),
                 None)
    if not start:
        return None
    end = closed_at(row)
    if row['status'] == 'parked':  # the work stopped when it was parked
        end = next(entry['at'] for entry in reversed(row['history'])
                   if entry.get('action') == 'park' and 'status' in entry['changes'])
    running = row['status'] not in ('done', 'cancelled', 'parked')
    return loads_time(start), end and loads_time(end), running


def done_times(rows, stage):
    return sorted(loads_time(closed_at(row)) for row in rows
                  if row['stage'] == stage and row['status'] == 'done' and closed_at(row))


def ticket_times(lookups, key, rows, reviews, participants, at, default_repo):
    """The ticket's segments by start time (one without a start sorts by its end)."""
    segments = []
    spans = {stage: sorted(((row, *span) for row in rows if row['stage'] == stage
                            for span in [row_span(row)] if span), key=lambda s: s[1])
             for stage in ('qa-draft', 'impl', 'qa')}
    for row, start, end, running in spans['qa-draft']:
        segments.append(segment('draft', start, end, running, at, row=row['id']))
    for number, (row, start, end, running) in enumerate(spans['impl'], 1):
        tests = row.get('tests') or {}
        segments.append(segment('impl', start, end, running, at, row=row['id'], round=number,
                                tests_seconds=tests.get('seconds'),
                                tests_spans=tests.get('spans')))
    # A review runs from its reviewers' launch to its recorded result. A reviewer launched
    # before the row started or before the row's previous result (one kept on from an
    # earlier round) did not start this review then: its start stays unknown.
    impl_rows = {row['id']: row for row in rows if row['stage'] == 'impl'}
    previous = {}
    for review in reviews:
        row = impl_rows.get(review.get('row'))
        end = optional_time(review.get('at'))
        if not row or not end:
            continue
        span = row_span(row)
        floor = max(filter(None, (span and span[0], previous.get(row['id']))), default=None)
        launches = [optional_time(entry.get('launched_at')) for entry in participants
                    if entry.get('review') == review['id'] and entry.get('row') == row['id']]
        start = None
        if launches and None not in launches and (floor is None or min(launches) > floor):
            start = min(launches)
        segments.append(segment('review', start, end, False, at, row=row['id'],
                                review=review['id']))
        previous[row['id']] = end
    # QA that started while an implementation round given out before it was unfinished waits
    # for that round; testing counts from its close. A round given out later is not waited for.
    for row, start, end, running in spans['qa']:
        waited = []
        for impl in impl_rows.values():
            given, closed = first_assigned(impl), closed_at(impl)
            closed = closed and loads_time(closed)
            if (impl['status'] == 'cancelled' or not given or loads_time(given) > start
                    or (closed and closed <= start)):
                continue
            if end is None or (impl['status'] == 'done' and closed and closed <= end):
                waited.append(closed if impl['status'] == 'done' else None)
        if not waited:
            segments.append(segment('qa', start, end, running, at, row=row['id']))
        elif None in waited:
            segments.append(segment('wait_impl', start, None, True, at, row=row['id']))
        else:
            segments.append(segment('wait_impl', start, max(waited), False, at, row=row['id']))
            segments.append(segment('qa', max(waited), end, running, at, row=row['id']))
    impl_done = done_times(rows, 'impl')
    segments += delivery_segments(lookups, rows, impl_done, at)
    for decision in lookups.decisions(default_repo):
        if key in decision['tickets']:
            segments.append(segment('wait_user', decision['asked'], decision['answered'],
                                    decision['pending'], at, decision=decision['id']))
    return sorted(segments, key=lambda s: s['start'] or s['end'] or '~')


def delivery_segments(lookups, rows, impl_done, at):
    """Waiting for the merge (from the last QA close, else the last implementation close, to
    when the delivered commits entered the integration branch) and, where the project deploys
    to production, for the deploy that first carried them all. Nothing while an implementation
    or QA row is open; no merge wait when the merge came first."""
    delivered = [row for row in rows if row['stage'] == 'impl' and row['status'] == 'done'
                 and row['evidence'].get('commit')]
    if not delivered or any(row['status'] in OPEN or row['status'] == 'unassigned'
                            for row in rows if row['stage'] in ('impl', 'qa')):
        return []
    start = max(done_times(rows, 'qa') or impl_done)
    places = [lookups.merged_at(row) for row in delivered]
    if None in places:
        return [segment('wait_merge', start, None, True, at)]
    landed = [lookups.landed_at(row) for row in delivered]
    merged = max(landed) if None not in landed else None
    found = []
    if merged is None or merged >= start:
        found.append(segment('wait_merge', start, merged, False, at))
    if not any(lookups.deploy(place)[0] for place in places):
        return found
    if len(set(places)) > 1:
        # Merged in several projects: no one deploy history tells when all of it went live.
        found.append(segment('wait_deploy', merged, None, False, at))
        return found
    deployed, running = None, True
    for commit, time in lookups.deploys(places[0]):
        if all(lookups.deploy_carries(place, commit, sha)
               for row, place in zip(delivered, places) for sha in row['evidence']['commit']):
            deployed, running = time, False
            break
    found.append(segment('wait_deploy', merged, deployed, running, at))
    return found


def build_tickets(doc, at, problems=None):
    """The ticket layer: one entry per canonical ticket, in the order tickets first appear. A
    row naming several tickets belongs to each of them. `problems` (collapsed, from the
    project's log) gives each ticket its findings per stage."""
    default_repo = tracker_repo(doc['workspace'])
    titles = doc.get('titles', {})
    groups = {}
    for item in doc['items']:
        for key in ticket_keys(item['ticket'], default_repo):
            groups.setdefault(key, []).append(item)
    lookups = Lookups(doc)
    reviewed = {review.get('row') for review in doc.get('reviews', [])}
    participants = doc.get('participants', [])
    tickets = []
    for key, rows in groups.items():
        steps = ticket_steps(lookups, rows, reviewed)
        state = ticket_state(rows, steps)
        starts = [time for time in map(first_assigned, rows) if time]
        running = state not in ('deployed', 'merged', 'done', 'cancelled')
        ends = [time for time in map(closed_at, rows) if time]
        end = at if running else (max(map(loads_time, ends)) if ends else None)
        minutes = (int((end - min(map(loads_time, starts))).total_seconds() // 60)
                   if starts and end else None)
        match = QUALIFIED_TICKET.fullmatch(key) or re.fullmatch(r'()#(\d+)', key)
        tickets.append({
            'key': key, 'repo': (match[1] or None) if match else None,
            'number': int(match[2]) if match else None,
            'title': titles.get(key, '' if match else key),
            'tiny': any(row.get('tiny') for row in rows),
            'state': state, 'state_label': TICKET_STATES[state],
            'steps': [{'key': step, 'label': STEPS[step], 'state': value}
                      for step, value in steps.items()],
            'now': ticket_now(rows, state, steps, at), 'items': [row['id'] for row in rows],
            'settings': ticket_settings(rows, participants),
            'findings': ticket_findings([p for p in (problems or {}).values()
                                         if p['ticket'] == key], steps),
            'started_at': stamp(min(map(loads_time, starts))) if starts else None,
            'total_minutes': minutes, 'running': running,
            'rework_rounds': rework_rounds(rows), 'change_size': latest_size(rows),
            'times': ticket_times(lookups, key, rows, doc.get('reviews', []), participants, at,
                                  default_repo)})
    return tickets


def latest_size(rows):
    """The change size of the ticket's latest closed row that has one, or None."""
    sized = [row for row in rows if row.get('change_size') and row.get('done_at')]
    return max(sized, key=lambda row: row['done_at'])['change_size'] if sized else None


def tickets_without_qa(doc):
    """Tickets with an impl row but no qa-draft/qa row (a cancelled one is a recorded exemption).
    A cancelled impl row never delivered anything, so it needs no QA."""
    qa_refs = set()
    for item in doc['items']:
        if item['stage'] in ('qa-draft', 'qa'):
            qa_refs |= ticket_refs(item['ticket'])
    missing = {}
    for item in doc['items']:
        if item['stage'] != 'impl' or item['status'] in ('cancelled', 'parked'):
            continue
        for ref in sorted(ticket_refs(item['ticket']), key=str):
            if ref not in qa_refs:
                missing.setdefault(f'{ref[0] or ""}{ref[1]}', []).append(item['id'])
    return missing


def tiny_tickets(doc):
    """The tiny tickets with an open or done impl row: {number: (impl row ids, docs_only,
    problems)}. The latest review of those rows that carries the four-limit confirmation says
    what the change touched. Docs, skill text and tests only: it needs that confirmation and a
    gate record on the impl row, and no QA row. Code touched, even a pure refactor: it needs a
    hands-on file on a confirmation of the same commit, recorded (--by) by a reviewer that
    review names who did not implement the ticket, and keeps the ordinary QA row (trial
    period)."""
    found = {}
    for item in doc['items']:
        if item['stage'] == 'impl' and item['status'] not in ('cancelled', 'parked') \
                and item.get('tiny'):
            for ref in sorted(ticket_refs(item['ticket']), key=str):
                found.setdefault(f'{ref[0] or ""}{ref[1]}', []).append(item)
    result = {}
    for number, rows in found.items():
        ids = [row['id'] for row in rows]
        # Each impl row is judged by its own latest confirmation; one code row makes the
        # ticket a code ticket.
        confirmations = [review for review in doc.get('reviews') or []
                         if isinstance(review, dict) and review.get('row') in ids
                         and review.get('tiny')]
        latest = {review['row']: review['tiny'] for review in confirmations}
        problems = []
        if len(latest) < len(ids):
            problems.append('no review result with the four-limit confirmation for impl item '
                            f'{", ".join(str(i) for i in ids if i not in latest)}: '
                            '`review-result --row <impl row> --reviewer <name> --clean '
                            '--tiny-confirm`')
        code = [t for t in latest.values() if (t.get('files') or {}).get('code', 1)]
        docs_only = len(latest) == len(ids) and not code
        if docs_only:
            if not any(row['evidence'].get('gate') for row in rows):
                problems.append('no test evidence: close the impl row with --gate <suite-gate '
                                'record fingerprint>')
        elif code:
            refused = []
            for row_id, tiny in latest.items():
                if not (tiny.get('files') or {}).get('code', 1):
                    continue
                # Any confirmation of the same final version may carry the evidence, so a
                # transcribed review after the reviewer's own one does not hide it.
                same = [review for review in confirmations if review['row'] == row_id
                        and review['tiny'].get('commit') == tiny.get('commit')
                        and any(verify_file(path)[1] is None
                                for path in review['tiny'].get('handson') or [])]
                reasons = [handson_recorder_problem(doc, next(r for r in rows if r['id'] == row_id),
                                                    review['tiny'].get('handson_by'),
                                                    review.get('reviewers') or [])
                           for review in same]
                if not same:
                    refused.append(None)
                elif all(reasons):
                    refused.append(f'impl item {row_id}: {reasons[-1]}')
            if refused:
                problems.append('code touched: the reviewer must attach a hands-on evidence file '
                                '(screenshot or log) itself with `review-result --by <reviewer '
                                'name> --reviewer <reviewer name> --clean --tiny-confirm '
                                '--handson <absolute path>`, also for a pure refactor'
                                + ''.join(f'; {reason}' for reason in refused if reason))
        result[number] = (ids, docs_only, problems)
    return result


def cmd_check(args):
    doc = read_only(args)
    failures, cancelled, parked = [], [], []
    tiny = tiny_tickets(doc)
    for number, (ids, _, problems) in tiny.items():
        if problems:
            failures.append({'id': ids[0], 'label': f'tiny ticket {number} (impl item '
                             f'{", ".join(map(str, ids))})', 'problems': problems})
    for number, ids in tickets_without_qa(doc).items() if doc.get('qa_coverage') else ():
        if tiny.get(number, (0, False, 0))[1]:
            continue  # tiny and only docs, skill text or tests: no QA row needed
        failures.append({'id': ids[0], 'label': f'ticket {number} (impl item {", ".join(map(str, ids))})',
                         'problems': ['no qa-draft or qa item covers it; add one, or cancel one '
                                      'with --reason to record why not']})
    repos = [{'id': item['id'], 'repo': item['repo']} for item in doc['items']
             if item.get('repo') and item['status'] != 'cancelled']
    for item in doc['items']:
        repo = f', repo {item["repo"]}' if item.get('repo') else ''
        label = f'item {item["id"]} ({item["ticket"]} {item["stage"]}{repo})'
        if item['status'] == 'cancelled':
            cancelled.append({'id': item['id'], 'label': label, 'reason': item['cancel_reason']})
            continue
        if item['status'] == 'parked':
            parked.append({'id': item['id'], 'label': label, 'reason': item['parked_reason'],
                           'from': item['parked_from'], 'cause': item.get('parked_cause')})
            continue
        if item['status'] != 'done':
            failures.append({'id': item['id'], 'label': label,
                             'problems': [f'not closed: {item["status"]}']})
            continue
        try:
            _, problems = verify(doc, item, item['evidence'])
        except Exception as error:  # A crash in a lookup must never read as a pass.
            problems = [f'evidence check failed: {error}']
        missing = [k for k in item['evidence_kinds'] if not item['evidence'].get(k)]
        problems += [f'{kind} evidence missing from the record' for kind in missing]
        if problems:
            failures.append({'id': item['id'], 'label': label, 'problems': problems})
    if args.json:
        print(json.dumps({'ok': not failures, 'failures': failures, 'cancelled': cancelled,
                          'parked': parked, 'repos': repos},
                         ensure_ascii=False, indent=1))
    else:
        print('ledger check: ' + ('FAIL' if failures else 'OK') +
              f' ({len(doc["items"])} items)')
        for entry in repos:
            print(f'- item {entry["id"]} repo: {entry["repo"]}')
        for failure in failures:
            print(f'- {failure["label"]}: ' + '; '.join(failure['problems']))
        for entry in cancelled:
            print(f'- cancelled {entry["label"]}: {entry["reason"]}')
        for entry in parked:
            print(f'- parked {entry["label"]}: {entry["reason"]}')
    return 1 if failures else 0


def lateness(item, at):
    """Minutes past the estimate and the deadline, counted only while they still apply; a
    blocked row has no deadline."""
    late = {}
    if item['status'] == 'in_progress' and item['estimate']:
        late['estimate'] = (at - loads_time(item['estimate'])).total_seconds() // 60
    if item['status'] in ('assigned', 'in_progress') and item['deadline']:
        late['deadline'] = (at - loads_time(item['deadline'])).total_seconds() // 60
    return {key: int(value) for key, value in late.items() if value > 0}


def cell(value):
    return '' if value is None else str(value).replace('|', '\\|').replace('\n', ' ')


def cmd_show(args):
    doc = read_only(args)
    at = now()
    default_repo = tracker_repo(doc['workspace'])
    rows = []
    for item in doc['items']:
        view = dict(item)
        view['late_minutes'] = lateness(item, at)
        view['card_mismatch'] = card_mismatch(item)
        view['stage_label'] = STAGES[item['stage']]
        view['status_label'] = STATUSES[item['status']]
        view['ticket_keys'] = ticket_keys(item['ticket'], default_repo)
        view['settings_text'] = row_settings_text(item)
        view['change_size_text'] = size_text(item.get('change_size'))
        view['tests_text'] = tests_text(item.get('tests'))
        rows.append(view)
    if getattr(args, 'rows', False) and not args.json:
        print(f'工作總表 {args.ledger}（更新於 {doc["updated_at"]}）\n')
        show_rows(rows)
        return 0
    problems = read_problems(doc)
    tickets = build_tickets(doc, at, problems)
    counts = {}
    for ticket in tickets:
        counts[ticket['state']] = counts.get(ticket['state'], 0) + 1
    # This ledger's problems: its tickets', and every one recorded through it (an escaped
    # problem names the ticket that caused it, often of an earlier round, or 不明); each id once.
    keys = {ticket['key'] for ticket in tickets}
    mine = [problem for problem in problems.values() if problem['ticket'] in keys
            or problem.get('ledger') == str(Path(args.ledger))]
    summary = stage_counts(mine, {p['stage'] for p in mine} | {
        entry['stage'] for ticket in tickets for entry in ticket['findings']['stages']})
    if args.json:
        print(json.dumps({'ledger': str(Path(args.ledger)), 'now': stamp(at),
                          'workspace': doc['workspace'], 'created_at': doc['created_at'],
                          'updated_at': doc['updated_at'], 'items': rows,
                          'tickets': tickets, 'ticket_counts': counts,
                          'reviews': doc.get('reviews', []),
                          'participants': doc.get('participants', []),
                          'problems': [problem_view(p) for p in mine],
                          'finding_summary': summary,
                          'problems_path': str(problems_path(doc)),
                          'deploy_step': any(step['key'] == 'deployed' for ticket in tickets
                                             for step in ticket['steps'])},
                         ensure_ascii=False, indent=1))
        return 0
    print(f'工作總表 {args.ledger}（更新於 {doc["updated_at"]}）\n')
    if args.times:
        show_times(tickets, default_repo)
        return 0
    show_tickets(tickets, counts, default_repo)
    show_summary(summary)
    return 0


def segment_names(times):
    """Each segment's name, with its round when the ticket has several of implementation,
    review or QA (as the board numbers them)."""
    counts, seen, names = {}, {}, []
    for entry in times:
        counts[entry['key']] = counts.get(entry['key'], 0) + 1
    for entry in times:
        seen[entry['key']] = seen.get(entry['key'], 0) + 1
        number = entry.get('round') or seen[entry['key']]
        numbered = entry['key'] in ('impl', 'review', 'qa') and counts[entry['key']] > 1
        names.append(f'{entry["label"]}（第 {number} 輪）' if numbered else entry['label'])
    return names


def show_times(tickets, default_repo):
    """Each ticket's segments: minutes (進行中 while under way), start and end, 不明 where no
    source gives the time."""
    print('各段用時')
    print('| 票 | 段 | 分鐘 | 開始 | 結束 |')
    print('|---|---|---|---|---|')
    for ticket in tickets:
        ref = ticket['key']
        if default_repo and ref.startswith(f'{default_repo}#'):
            ref = ref[len(default_repo):]
        if not ticket['times']:
            print(f'| {cell(ref)} | 沒有紀錄 |  |  |  |')
        for entry, name in zip(ticket['times'], segment_names(ticket['times'])):
            took = (UNKNOWN_TIME if entry['minutes'] is None
                    else minutes_text(entry['minutes']))
            if entry['running']:
                took += '（進行中）'
            if entry.get('tests_seconds'):
                took += f'，測試 {seconds_text(entry["tests_seconds"])}'
            end = '進行中' if entry['running'] else entry['end'] or UNKNOWN_TIME
            print('| ' + ' | '.join(cell(value) for value in (
                ref, name, took, entry['start'] or UNKNOWN_TIME, end)) + ' |')


def show_tickets(tickets, counts, default_repo):
    summary = '、'.join(f'{counts[state]} 張{label}' for state, label in TICKET_STATES.items()
                       if counts.get(state))
    print(f'{len(tickets)} 張票：{summary}' if tickets else '沒有票')
    print('\n| 票 | 標題 | 進度 | 現在 | 模型 | 問題 | 用時 | 改動 | 列 |')
    print('|---|---|---|---|---|---|---|---|---|')
    for ticket in tickets:
        ref = ticket['key']
        if default_repo and ref.startswith(f'{default_repo}#'):
            ref = ref[len(default_repo):]
        progress = ' '.join(f'{step["label"]}{STEP_MARKS[step["state"]]}'
                            for step in ticket['steps'])
        took = ''
        if ticket['total_minutes'] is not None:
            took = ('已 ' if ticket['running'] else '') + minutes_text(ticket['total_minutes'])
        if ticket['rework_rounds']:
            took = '・'.join(filter(None, (took, f'修 {ticket["rework_rounds"]} 輪')))
        models = '；'.join(f'{stage["label"]} {stage["text"]}' for stage in ticket['settings'])
        print('| ' + ' | '.join(cell(value) for value in (
            ref, ticket['title'] + ('（小改動）' if ticket['tiny'] else ''), progress,
            ticket['now'], models, ticket['findings']['text'], took,
            size_text(ticket['change_size']),
            ','.join(map(str, ticket['items'])))) + ' |')


def show_summary(summary):
    print('\n哪個階段找出多少問題')
    if not summary:
        print('還沒有記下的問題')
        return
    print('| 發現階段 | 甲 | 乙 | 丙 | 合計 | 其中測試抓到 |')
    print('|---|---|---|---|---|---|')
    for entry in summary:
        print('| ' + ' | '.join(str(value) for value in (
            entry['label'], *entry['levels'].values(), entry['count'], entry['caught'])) + ' |')


def show_rows(rows):
    print('| # | 票號 | 階段 | 負責 | 模型 | 狀態 | 依賴 | 預計完成 | 備註 |')
    print('|---|---|---|---|---|---|---|---|---|')
    for row in rows:
        status = row['status_label']
        if 'estimate' in row['late_minutes']:
            status += f'（超過預計 {row["late_minutes"]["estimate"]} 分）'
        notes = [text for text in (
            row.get('tiny') and '小改動',
            row['blocked_reason'] and f'受阻：{row["blocked_reason"]}',
            row['cancel_reason'] and f'取消：{row["cancel_reason"]}',
            row['status'] == 'parked' and f'擱置：{row["parked_reason"]}',
            row['follows'] and f'接續自 {row["follows"]}',
            row['card_mismatch'] and f'任務卡不一致：{row["card_mismatch"]}',
            row['progress'] and f'進度：{row["progress"]}',
            row.get('done_at') and f'結案：{row["done_at"]}',
            row['change_size_text'] and f'改動：{row["change_size_text"]}',
            row['tests_text']) if text]
        print('| ' + ' | '.join(cell(value) for value in (
            row['id'], row['ticket'], row['stage_label'], row['agent'], row['settings_text'],
            status,
            ','.join(map(str, row['depends_on'])), row['estimate'], '；'.join(notes))) + ' |')


def cmd_repair(args):
    reason = required_text('--reason', args.reason)
    store = Store(args.ledger)
    with locked(store, exclusive=True):
        at = stamp(now())
        entry = {'at': at, 'by': actor(args), 'reason': reason, 'item': None}
        if args.from_journal:
            doc = read_journal(store)
            entry['action'] = 'repair-from-journal'
        else:
            try:
                data = store.path.read_bytes()
                doc = parse_ledger(data)
            except FileNotFoundError:
                raise Failure(f'ledger missing: {store.path}; use repair --from-journal') from None
            except (ValueError, UnicodeError) as error:
                raise Failure(f'ledger is malformed ({error}); use repair --from-journal, '
                              'which rebuilds it from the journal') from error
            sealed = store.seal.read_text().strip() if store.seal.exists() else None
            if sealed == digest(data) and journal_tail_seal(store) == sealed:
                raise Failure('ledger seal and journal match; nothing to repair')
            entry['action'] = 'repair-seal'
        doc['history'].append({key: entry[key] for key in ('at', 'by', 'action', 'reason')})
        doc['updated_at'] = at
        current = store.path.read_bytes() if store.path.exists() else None
        save(store, doc, current, entry)
        load(store)  # report failure rather than success when the repair did not take
    print(f'ledger repaired ({entry["action"]}): {store.path}')
    if args.from_journal:
        cmd_show(argparse.Namespace(ledger=args.ledger, json=False, rows=True))


# ---- CLI ------------------------------------------------------------------------------

def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--ledger', required=True, help='absolute path of the ledger JSON')
    common.add_argument('--by', help='who acts; default $HCOM_INSTANCE_NAME, then the OS user. '
                        'HCOM names are stored as full names')
    parser = argparse.ArgumentParser(description='LAT work ledger')
    commands = parser.add_subparsers(dest='command', required=True)

    def command(name, text, item=True):
        sub = commands.add_parser(name, parents=[common], help=text)
        if item:
            sub.add_argument('id', type=int, help='item number')
        return sub

    sub = command('init', 'Create a new ledger', item=False)
    sub.add_argument('--workspace', required=True, help='main workspace (absolute)')
    sub.add_argument('--integration-branch', help='branch every commit may reach, e.g. dev')
    sub.add_argument('--orchestrator', help='HCOM name allowed to cancel items, stored as the '
                     'full name')
    sub = command('add', 'Add an item', item=False)
    sub.add_argument('--ticket', required=True)
    sub.add_argument('--title', help="what the ticket solves, for each ticket the row names; "
                     "without it a numbered ticket's tracker title is read once (a failure "
                     'leaves it empty)')
    sub.add_argument('--stage', required=True, choices=sorted(STAGES))
    sub.add_argument('--evidence', required=True, action='append',
                     help='commit, gate and/or file; comma-separated or repeated')
    sub.add_argument('--depends', help='comma-separated item numbers')
    sub.add_argument('--follows', type=int, help='item this one continues')
    sub.add_argument('--deadline', help='ignored (kept for older callers): the deadline is '
                     'the estimate + 1h')
    sub.add_argument('--branch', help='branch the commit evidence must reach')
    sub.add_argument('--repo', help='absolute path of the git repo the commit evidence lives in')
    sub.add_argument('--old-round', action='store_true',
                     help="add to an earlier round's ledger <session>-r<N>.json on purpose; "
                     "without it such a ledger is refused when its session record names "
                     'another ledger')
    sub.add_argument('--tiny', action='store_true',
                     help='tiny-change lane for this one ticket; marks every row of the ticket. '
                     'Needs both declarations below')
    sub.add_argument('--no-feature', action='store_true',
                     help='with --tiny: the orchestrator declares the change adds no feature')
    sub.add_argument('--no-format-change', action='store_true',
                     help='with --tiny: the orchestrator declares the change keeps every data '
                     'and storage format')
    sub = command('assign', 'Give an item to an agent')
    sub.add_argument('--agent', required=True, help='HCOM name, stored as the full name')
    sub.add_argument('--native', action='store_true',
                     help='Claude built-in agent without an HCOM name: --agent is kept as given')
    sub.add_argument('--card', required=True, help='task card path')
    sub.add_argument('--deadline', help='ignored (kept for older callers)')
    sub = command('start', 'Agent starts work')
    sub.add_argument('--eta', required=True, help='expected finish: ISO 8601 or +N[m|h|d]')
    sub = command('update', 'Record progress or change times, card or dependencies')
    sub.add_argument('--eta', help='new estimate; the deadline moves to it + 1h')
    sub.add_argument('--deadline', help='ignored (kept for older callers)')
    sub.add_argument('--progress')
    sub.add_argument('--card')
    sub.add_argument('--branch', help='branch the commit evidence must reach')
    sub.add_argument('--repo', help='absolute path of the git repo the commit evidence lives in')
    sub.add_argument('--merged-into', help="local long-lived branch that holds the row's commits; "
                     'refused unless it does. The row is checked there from then on')
    sub.add_argument('--depends', help='replace dependencies; empty string clears them')
    sub.add_argument('--reason')
    sub = command('block', 'Mark an item blocked')
    sub.add_argument('--reason', required=True, help='what it waits for')
    sub = command('unblock', 'Resume a blocked item')
    sub.add_argument('--reason')
    sub = command('done', 'Close an item with evidence')
    sub.add_argument('--commit', action='append')
    sub.add_argument('--repo', help='git repo to verify --commit in (absolute; replaces the '
                     "row's repo). Refused when it is not a git repo or lacks the commit; the "
                     "row's branch and the integration branch must contain the commit where "
                     "they exist in that repo; a named branch that is gone falls back to the "
                     "repo's default branch, and with no branch named only the commit's "
                     'existence is checked')
    sub.add_argument('--gate', action='append', help='suite-gate record fingerprint')
    sub.add_argument('--file', action='append', help='absolute path of a report or checklist')
    sub.add_argument('--no-findings', action='store_true',
                     help='a qa row found no problem. Otherwise a qa row closes only after its '
                     'own agent recorded a qa-stage problem since its latest start, and an impl '
                     'row only after a review result for it since then')
    sub = command('amend', 'Note a later change on a closed item; evidence given replaces '
                  'that kind')
    sub.add_argument('--reason', required=True, help='what changed after the close')
    sub.add_argument('--commit', action='append')
    sub.add_argument('--gate', action='append', help='suite-gate record fingerprint')
    sub.add_argument('--file', action='append', help='absolute path of a report or checklist')
    sub = command('review-result', "Record a review of a row with each reviewer's actual "
                  'model and effort', item=False)
    sub.add_argument('--row', type=int, required=True, help='the ledger row the review covers')
    sub.add_argument('--reviewer', action='append', required=True,
                     help='HCOM name of a reviewer (repeat for each); a name HCOM does not list, '
                     'such as a native sub-agent (its name or sub-agent id), is kept as given '
                     'and read from the sub-agent transcripts of the --by Claude agent, else '
                     'marked unverified; also unverified when only sub-agents older than the '
                     "row's latest review record are found")
    sub.add_argument('--clean', action='store_true', help='the review found nothing')
    sub.add_argument('--final', action='store_true',
                     help='impl row only: this review is of a candidate the implementer declared '
                     'final. `park --cause review-stuck` counts only these')
    sub.add_argument('--note', help='free text kept with the result')
    sub.add_argument('--finding', action='append', metavar='LEVEL:TEXT',
                     help='one problem the review found, as "<甲|乙|丙>:<one line>" (repeat for '
                     'each; instead of --clean). Each becomes a review-stage problem in the '
                     "project's problem log, found by the reviewers named; record one review "
                     'per reviewer to keep finders apart')
    sub.add_argument('--ticket', help='with --finding on a row covering several tickets: the '
                     'one the findings belong to')
    sub.add_argument('--rerun-ack', action='append', metavar='FINGERPRINT',
                     help='a gate record (12+ characters of its fingerprint) that passed only on '
                     'the automatic rerun and that the reviewers looked at; needs --note saying '
                     'what the first failures were. Until then the ledger and the merge check do '
                     'not take that record as evidence')
    sub.add_argument('--tiny-confirm', action='store_true',
                     help="for a tiny-lane row, with --clean: the reviewers confirm all four "
                     'limits (one ticket, at most 30 added code lines, no new feature, no data '
                     "or storage format change). Runs the tiny check on the row's work first")
    sub.add_argument('--handson', action='append', metavar='FILE',
                     help="with --tiny-confirm: absolute path of the reviewer's hands-on "
                     'evidence (screenshot or log); `check` needs it when the change touches '
                     'code, also for a pure refactor. Only a named --reviewer that did not '
                     'implement the ticket records it, as --by (a reviewer HCOM does not list '
                     'uses the name it was given)')
    sub.add_argument('--tiny-hints', metavar='TEXT',
                     help='with --tiny-confirm: how each hint the tiny check showed was checked; '
                     'required when it shows any')
    sub = command('park', 'Park a row that cannot go on, with the reason; rows depending on it '
                  'are parked too (needs an unattended grant in effect; orchestrator only)')
    sub.add_argument('--reason', required=True, help='why it cannot go on')
    sub.add_argument('--cause', required=True, choices=('review-stuck', 'spec-review-limit'),
                     help='review-stuck: an impl row whose final candidate was reopened twice '
                     'and a further final review (review-result --final) has a 甲/乙 finding; '
                     'spec-review-limit: a spec-review row with 3 recorded review rounds and '
                     'a 甲/乙 (must-fix) finding in round 3. Checked from the ledger')
    sub.add_argument('--question', metavar='ID',
                     help='required: the pending decision record (sent with `question ask`) that '
                     'asks the user about this row; without it park prints the command to ask. '
                     'unpark then waits for its human answer')
    sub = command('unpark', 'Return a parked row, and the rows parked because of it, to the '
                  "state they had, once the row's park question has a human answer "
                  '(orchestrator only)')
    sub.add_argument('--reason', required=True, help='what the user decided')
    sub = command('tiny-off', "Take the item's ticket off the tiny lane (orchestrator only)")
    sub.add_argument('--reason', required=True)
    stages = ', '.join(f'{key} ({label})' for key, label in PROBLEM_STAGES.items())
    sub = command('problem', "Record a problem in the project's problem log; prints its id",
                  item=False)
    sub.add_argument('--stage', required=True, choices=list(PROBLEM_STAGES),
                     help=f'where it was found: {stages}. Review findings go through '
                     'review-result; post-merge, suite and both post-deploy ones are recorded '
                     'by the '
                     'orchestrator')
    sub.add_argument('--level', required=True, choices=LEVELS)
    sub.add_argument('--text', required=True, help='the problem in one line')
    sub.add_argument('--row', type=int, help='the ledger row it was found on (a qa row records '
                     'its own findings with it); its ticket is the problem\'s')
    sub.add_argument('--ticket', help='the ticket whose change caused it (one); without --row '
                     f'it must be a ticket of this ledger, except after merging, where any '
                     f'ticket of the project or {UNKNOWN_TICKET} is taken')
    sub.add_argument('--finder', help='who found it: an agent, user or suite-gate (default: '
                     'whoever records it)')
    sub.add_argument('--caught', metavar='FINGERPRINT',
                     help='a test caught it: the gate record of that run')
    sub = command('problem-update', 'Add a resolution to a problem, or correct it, by its id',
                  item=False)
    sub.add_argument('problem', help='problem id, e.g. P3')
    group = sub.add_mutually_exclusive_group()
    group.add_argument('--fixed', metavar='COMMIT', help='fixed by this commit')
    group.add_argument('--known-limit', action='store_true', help='kept as a known limitation')
    group.add_argument('--wontfix', metavar='REASON', help='not handled, and why')
    group.add_argument('--new-ticket', metavar='TICKET', help='moved to this ticket')
    sub.add_argument('--repo', help='with --fixed: the git repo holding the commit (default: '
                     "the ledger's workspace)")
    sub.add_argument('--level', choices=LEVELS, help='correct the level')
    sub.add_argument('--text', help='correct the line')
    sub.add_argument('--finder', help='correct who found it')
    sub.add_argument('--stage', choices=[s for s in PROBLEM_STAGES if s != 'review'],
                     help='correct the stage')
    sub.add_argument('--ticket', help='correct the ticket')
    sub.add_argument('--caught', metavar='FINGERPRINT', help='a test caught it after all')
    sub.add_argument('--reason', help='what was wrong; required with a correction')
    sub = command('problems', "List the project's problems, current state with history",
                  item=False)
    sub.add_argument('--ticket', help=f'only this ticket\'s (or {UNKNOWN_TICKET})')
    sub.add_argument('--json', action='store_true')
    sub = command('cancel', 'Cancel an item (orchestrator only)')
    sub.add_argument('--reason', required=True)
    sub = command('reassign', 'Hand an open item to another agent')
    sub.add_argument('--agent', required=True, help='HCOM name, stored as the full name')
    sub.add_argument('--native', action='store_true',
                     help='Claude built-in agent without an HCOM name: --agent is kept as given')
    sub.add_argument('--card')
    sub.add_argument('--reason', required=True)
    for name, text in (('next', 'Items ready to dispatch'), ('check', 'Verify every item')):
        command(name, text, item=False).add_argument('--json', action='store_true')
    sub = command('show', 'Print the ledger grouped by ticket', item=False)
    sub.add_argument('--json', action='store_true',
                     help="every row as today, plus a tickets section (the ticket table's data)")
    sub.add_argument('--rows', action='store_true', help='one line per row instead of per ticket')
    sub.add_argument('--times', action='store_true',
                     help="each ticket's time per stage (minutes, start, end; 不明 where unknown)")
    sub = command('repair', 'Accept a hand edit or rebuild from the journal', item=False)
    sub.add_argument('--reason', required=True)
    sub.add_argument('--from-journal', action='store_true')
    return parser


def main():
    args = build_parser().parse_args()
    handlers = {'init': cmd_init, 'add': cmd_add, 'assign': cmd_assign, 'start': cmd_start,
                'update': cmd_update, 'block': cmd_block, 'unblock': cmd_unblock,
                'done': cmd_done, 'amend': cmd_amend, 'cancel': cmd_cancel,
                'tiny-off': cmd_tiny_off, 'park': cmd_park, 'unpark': cmd_unpark,
                'reassign': cmd_reassign,
                'review-result': cmd_review_result,
                'problem': cmd_problem, 'problem-update': cmd_problem_update,
                'problems': cmd_problems,
                'next': cmd_next, 'check': cmd_check, 'show': cmd_show,
                'repair': cmd_repair}
    try:
        if args.command not in READ_ONLY:
            resolve_names(args)
        return handlers[args.command](args) or 0
    except (Failure, ValueError, OSError) as error:
        print(f'lat-ledger: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
