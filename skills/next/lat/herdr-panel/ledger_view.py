"""Read a sealed original ledger or a verified LAT 2 journal, then group rows for the board."""
from collections import Counter, defaultdict
from datetime import datetime, timezone
import fcntl
import hashlib
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import lat_ledger
from lat_preauth import shared_lat_dir

VERSION = 1
STAGES = {'impl': '實作', 'review': '審查', 'qa-draft': 'QA 草稿', 'qa': '驗收',
          'merge': '整合', 'spec-review': 'Spec 審查', 'research': '研究', 'advisor': '參謀',
          'other': '其他'}
STATUSES = {'unassigned': '未派', 'assigned': '已派', 'in_progress': '進行中',
            'blocked': '受阻', 'parked': '擱置', 'done': '已結案', 'cancelled': '已取消'}
KINDS = ('commit', 'gate', 'file')
OPEN = ('assigned', 'in_progress', 'blocked')
STEPS = {'draft': '草稿', 'impl': '實作', 'review': '審查', 'qa': '驗收', 'merged': '合併',
         'deployed': '上線'}
STEP_STAGES = {'draft': ('qa-draft',), 'impl': ('impl',), 'review': ('review',), 'qa': ('qa',)}
PROBLEM_STAGES = {'self': '自查', 'test': '自動測試', 'review': '審查', 'qa': '驗收',
                  'post-merge': '合併後測試', 'suite': '背景整套',
                  'post-deploy-user': '上線後（使用者）', 'post-deploy': '上線後（其他）'}
LEVELS = ('甲', '乙', '丙')
ZERO_SHOWN = {'review': 'review', 'qa': 'qa', 'post-deploy-user': 'deployed'}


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

def legacy(path):
    if not path.is_absolute() or not path.is_file():
        raise ValueError(f'no ledger at {path}')
    with open(str(path) + '.lock', 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        data = path.read_bytes()
        doc = json.loads(data)
        validate(doc)
        seal = hashlib.sha256(data).hexdigest()
        if Path(str(path) + '.seal').read_text().strip() != seal:
            raise ValueError(f'seal mismatch: {path}')
        with open(str(path) + '.journal.jsonl', 'rb') as stream:
            stream.seek(0, 2)
            end = position = stream.tell()
            tail = b''
            while position and tail.count(b'\n') < 2:
                position = max(0, position - 65536)
                stream.seek(position)
                tail = stream.read(end - position)
        if json.loads(tail.rstrip(b'\n').rpartition(b'\n')[2]).get('seal') != seal:
            raise ValueError(f'journal does not end with this ledger state: {path}')
    return doc


def legacy_problems(path, groups, ledger):
    by_id = {}
    if path.is_file():
        for line in path.read_text().splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or not isinstance(entry.get('id'), str):
                continue
            key = entry['id']
            if entry.get('op') == 'record':
                by_id.setdefault(key, entry)
            elif key in by_id and entry.get('op') == 'update':
                by_id[key].update(entry.get('changes') or {})
                if entry.get('resolution'):
                    by_id[key]['resolution'] = entry['resolution']
    return [p for p in by_id.values() if p.get('ticket') in groups or p.get('ledger') == str(ledger)]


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


def lateness(item, at):
    """Minutes past the estimate and the deadline, counted only while they still apply; a
    blocked row has no deadline."""
    late = {}
    if item['status'] == 'in_progress' and item['estimate']:
        late['estimate'] = (at - datetime.fromisoformat(item['estimate'])).total_seconds() // 60
    if item['status'] in ('assigned', 'in_progress') and item['deadline']:
        late['deadline'] = (at - datetime.fromisoformat(item['deadline'])).total_seconds() // 60
    return {key: int(value) for key, value in late.items() if value > 0}


def ticket(key, rows, problems, titles):
    stages = {name: rows_step([r for r in rows if r['stage'] in labels])
              for name, labels in STEP_STAGES.items()}
    statuses = {r['status'] for r in rows}
    state = next(s for s in ('parked', 'in_progress', 'blocked', 'assigned', 'unassigned',
                             'done', 'cancelled') if s in statuses)
    match = re.fullmatch(r'(?:(.+))?#(\d+)', key)
    return dict(key=key, repo=match[1] if match else None, number=int(match[2]) if match else None,
                title=titles.get(key, ''), state=state, state_label=STATUSES[state],
                items=[r['id'] for r in rows], running=state not in ('done', 'cancelled'),
                steps=[dict(key=k, label=STEPS[k], state=v) for k, v in stages.items() if v],
                now='／'.join(r['progress'] for r in rows if r.get('progress') and r['status'] in OPEN),
                findings=ticket_findings([p for p in problems if p['ticket'] == key], stages))


def show(path, modern):
    doc = lat_ledger.read(path) if modern else legacy(path)
    at = datetime.now(timezone.utc)
    default_repo = lat_ledger.tracker_repo(doc['workspace'])
    groups = defaultdict(list)
    rows = []
    for item in doc['items']:
        keys = ticket_keys(item['ticket'], default_repo)
        for key in keys:
            groups[key].append(item)
        actual = item.get('actual') or {}
        settings = actual.get('done') or actual.get('bind') or item
        view = dict(item, ticket_keys=keys, late_minutes=lateness(item, at),
                    stage_label=STAGES[item['stage']], status_label=STATUSES[item['status']],
                    settings_text='・'.join(filter(None, (settings.get('model'), settings.get('effort')))))
        if modern:
            parts = [item['progress']] if item['progress'] else []
            for field in (*lat_ledger.CARD, 'files'):
                if field != 'model' and (value := item.get(field.replace('-', '_'))):
                    parts.append(f"{field}: {', '.join(value) if isinstance(value, list) else value}")
            view['progress'] = ' · '.join(parts)
        rows.append(view)
    problem_path = shared_lat_dir(doc['workspace']) / 'problems.jsonl'
    if modern:
        keys = {r['id']: r['ticket_keys'][0] for r in rows}
        problems = [dict(p, id=str(p['id']), text=p['description'], ticket=keys[p['row']])
                    for p in doc['problems']]
    else:
        problems = legacy_problems(problem_path, groups, path)
    tickets = [ticket(k, group, problems, doc.get('titles', {})) for k, group in groups.items()]
    return dict(ledger=str(path), workspace=doc['workspace'], now=at.isoformat(),
                created_at=doc['created_at'], updated_at=doc['updated_at'], items=rows,
                tickets=tickets, ticket_counts=Counter(t['state'] for t in tickets),
                reviews=doc.get('reviews', []), participants=doc.get('participants', []),
                problems=problems, problems_path=None if modern else str(problem_path),
                finding_summary=stage_counts(problems, {p['stage'] for p in problems}))


if __name__ == '__main__':
    try:
        print(json.dumps(show(Path(sys.argv[1]), sys.argv[2] == 'v2'), ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(str(error))
