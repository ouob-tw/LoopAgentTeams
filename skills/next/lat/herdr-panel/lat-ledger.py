"""Board dependencies retained from the original lat-ledger.py."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from _lat_common import run_cli, shared_lat_dir
from _lat_tracker import tracker_repo
NOW_ENV = 'LAT_LEDGER_NOW'
VERSION = 1
STAGES = {'impl': '實作', 'review': '審查', 'qa-draft': 'QA 草稿', 'qa': '驗收',
          'merge': '整合', 'spec-review': 'Spec 審查', 'research': '研究', 'advisor': '參謀',
          'other': '其他'}
STATUSES = {'unassigned': '未派', 'assigned': '已派', 'in_progress': '進行中',
            'blocked': '受阻', 'parked': '擱置', 'done': '已結案', 'cancelled': '已取消'}
KINDS = ('commit', 'gate', 'file')
OPEN = ('assigned', 'in_progress', 'blocked')
CARD_FIELD = re.compile(r'-\s+([^：:\n]+)[：:]\s*(.*)')
CARD_CLOSED = ('committed', 'merged', 'completed')
RELATIVE = re.compile(r'\+(\d+)([mhd])')
STEPS = {'draft': '草稿', 'impl': '實作', 'review': '審查', 'qa': '驗收', 'merged': '合併',
         'deployed': '上線'}
STEP_STAGES = {'draft': ('qa-draft',), 'impl': ('impl',), 'review': ('review',), 'qa': ('qa',)}
TICKET_STATES = {'parked': '擱置', 'in_progress': '進行中', 'blocked': '受阻',
                 'assigned': '已派', 'unassigned': '未派', 'deployed': '已上線', 'merged': '已合併',
                 'done': '已結案', 'cancelled': '已取消'}
DEPLOY_ACTION = 'deploy-prod'
QUALIFIED_TICKET = re.compile(r'([\w.-]+/[\w.-]+)#(\d+)')
UNVERIFIED = '未查證'
PROBLEMS_FILE = 'problems.jsonl'
PROBLEM_STAGES = {'self': '自查', 'test': '自動測試', 'review': '審查', 'qa': '驗收',
                  'post-merge': '合併後測試', 'suite': '背景整套',
                  'post-deploy-user': '上線後（使用者）', 'post-deploy': '上線後（其他）'}
LEVELS = ('甲', '乙', '丙')
ZERO_SHOWN = {'review': 'review', 'qa': 'qa', 'post-deploy-user': 'deployed'}


class Failure(Exception):
    """The request cannot be served; the message goes to stderr."""


def now():
    fixed = os.environ.get(NOW_ENV)
    return parse_time(fixed, base=None) if fixed else datetime.now(timezone.utc)


def parse_time(text, base):
    """ISO 8601 (naive means Taipei time) or +N[m|h|d] from base; returns aware UTC."""
    match = RELATIVE.fullmatch(text.strip())
    if match and base is not None:
        unit = {'m': 'minutes', 'h': 'hours', 'd': 'days'}[match.group(2)]
        return base + timedelta(**{unit: int(match.group(1))})
    try:
        value = datetime.fromisoformat(text.strip().replace('Z', '+00:00'))
    except ValueError as error:
        raise Failure(f'invalid time {text!r}: use ISO 8601 or +N[m|h|d]') from error
    if value.tzinfo is None:
        value = value.replace(tzinfo=ZoneInfo('Asia/Taipei'))
    return value.astimezone(timezone.utc)


def stamp(value):
    return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def loads_time(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


class Store:
    def __init__(self, path):
        path = Path(path)
        if not path.is_absolute():
            raise Failure(f'--ledger must be an absolute path: {path}')
        self.path = path
        self.seal = path.with_name(path.name + '.seal')
        self.journal = path.with_name(path.name + '.journal.jsonl')
        self.lock = path.with_name(path.name + '.lock')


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


def problems_path(doc):
    return shared_lat_dir(doc['workspace']) / PROBLEMS_FILE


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


def problem_view(problem):
    """A problem as `problems` and `show --json` give it, with labels for display."""
    resolution = problem.get('resolution') or {}
    return {**problem, 'stage_label': (STAGES | PROBLEM_STAGES).get(problem['stage'], problem['stage']),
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
    for stage, label in (STAGES | PROBLEM_STAGES).items():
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
SEGMENTS = {'draft': '草稿', 'impl': '實作', 'review': '審查', 'wait_impl': '等實作',
            'qa': 'QA 實測', 'wait_merge': '等合併', 'wait_deploy': '等上線',
            'wait_user': '等使用者'}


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


def lateness(item, at):
    """Minutes past the estimate and the deadline, counted only while they still apply; a
    blocked row has no deadline."""
    late = {}
    if item['status'] == 'in_progress' and item['estimate']:
        late['estimate'] = (at - loads_time(item['estimate'])).total_seconds() // 60
    if item['status'] in ('assigned', 'in_progress') and item['deadline']:
        late['deadline'] = (at - loads_time(item['deadline'])).total_seconds() // 60
    return {key: int(value) for key, value in late.items() if value > 0}


def show(path, modern):
    if modern:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
        import lat_ledger
        doc = lat_ledger.read(path)
        for index, review in enumerate(doc['reviews'], 1):
            review['id'] = index
        for row in doc['items']:
            row.setdefault('cancel_reason', None)
    else:
        store = Store(path)
        with locked(store, exclusive=False):
            doc = load(store)[0]
    at = now()
    default_repo = tracker_repo(doc['workspace'])
    rows = []
    for item in doc['items']:
        view = dict(item)
        view['late_minutes'] = lateness(item, at)
        view['card_mismatch'] = None if modern else card_mismatch(item)
        view['stage_label'] = STAGES[item['stage']]
        view['status_label'] = STATUSES[item['status']]
        view['ticket_keys'] = ticket_keys(item['ticket'], default_repo)
        view['settings_text'] = row_settings_text(item)
        view['change_size_text'] = size_text(item.get('change_size'))
        view['tests_text'] = tests_text(item.get('tests'))
        if modern:
            # The unchanged board renders settings and progress, not arbitrary row fields.
            view['settings_text'] = '・'.join(filter(None, (item.get('model'), item.get('effort'))))
            fields = ('tag', 'branch', 'worktree', 'base_commit', 'owned_resources', 'live_actions',
                      'preflight', 'visual_acceptance', 'full_suite', 'runs', 'temp_paths', 'files')
            parts = [item['progress']] if item['progress'] else []
            for key in fields:
                if value := item.get(key):
                    parts.append(f"{key.replace('_', '-')}: {', '.join(value) if isinstance(value, list) else value}")
            view['progress'] = ' · '.join(parts)
        rows.append(view)
    if modern:
        keys = {row['id']: row['ticket_keys'][0] for row in rows}
        problems = {p['id']: dict(p, id=str(p['id']), ticket=keys[p['row']], text=p['description'])
                    for p in doc['problems']}
    else:
        problems = read_problems(doc)
    tickets = build_tickets(doc, at, problems)
    counts = {}
    for ticket in tickets:
        counts[ticket['state']] = counts.get(ticket['state'], 0) + 1
    # This ledger's problems: its tickets', and every one recorded through it (an escaped
    # problem names the ticket that caused it, often of an earlier round, or 不明); each id once.
    keys = {ticket['key'] for ticket in tickets}
    mine = [problem for problem in problems.values() if problem['ticket'] in keys
            or problem.get('ledger') == str(path)]
    summary = stage_counts(mine, {p['stage'] for p in mine} | {
        entry['stage'] for ticket in tickets for entry in ticket['findings']['stages']})
    return {'ledger': str(path), 'now': stamp(at),
            'workspace': doc['workspace'], 'created_at': doc['created_at'],
            'updated_at': doc['updated_at'], 'items': rows,
            'tickets': tickets, 'ticket_counts': counts,
            'reviews': doc.get('reviews', []),
            'participants': doc.get('participants', []),
            'problems': [problem_view(p) for p in mine],
            'finding_summary': summary,
            'problems_path': None if modern else str(problems_path(doc)),
            'deploy_step': any(step['key'] == 'deployed' for ticket in tickets
                               for step in ticket['steps'])}


if __name__ == '__main__':
    try:
        print(json.dumps(show(Path(sys.argv[1]), sys.argv[2] == 'v2'), ensure_ascii=False))
    except (Failure, OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(str(error))
