"""Work ledger and delivery checks."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import _journal
from lat_session import CLIENTS, session_path


def now():
    return datetime.now(timezone.utc).isoformat()


def current(workspace, sid):
    directory = Path(workspace) / '.lat/v2/ledgers'
    rounds = [int(m[1]) for p in directory.glob('*.json*')
              if (m := re.fullmatch(re.escape(sid) + r'-r(\d+)\.jsonl?', p.name))]
    return directory / f'{sid}-r{max(rounds)}.json' if rounds else None


def empty(workspace, sid, agent):
    return dict(version=1, workspace=str(workspace), session_id=sid, orchestrator=agent,
                next_id=1, items=[], reviews=[], problems=[], history=[], titles={},
                created_at=now(), updated_at=now())


def activate(workspace, sid, agent, integration_branch=None):
    previous = current(workspace, sid)
    number = int(previous.stem.rsplit('-r', 1)[1]) + 1 if previous else 1
    path = workspace / '.lat/v2/ledgers' / f'{sid}-r{number}.json'
    with _journal.locked(path):
        if path.with_suffix('.jsonl').exists():
            raise ValueError('Round already exists. Retry session activate.')
        doc = empty(workspace, sid, agent)
        doc['integration_branch'] = integration_branch
        _journal.append(path, _journal.ZERO, doc, 'activate')
    return number, str(path)


def load(path):
    tip, doc, pending = _journal.load(path)
    if pending:
        if doc is None:
            doc = empty(path.resolve().parents[3], path.stem.rsplit('-r', 1)[0],
                        os.environ.get('HCOM_INSTANCE_NAME', 'controller'))
        for key, values in pending.get('replacements', {}).items():
            doc['items'][int(key) - 1]['evidence'] = values
        for row in pending.get('restored', []):
            doc['items'].append(row)
            doc['next_id'] += 1
        _journal.projection(path, doc, pending)
    return tip, doc, pending


def block_question(workspace, sid, row_id, identifier, replaces=None, share=False):
    path = current(workspace, sid)
    if not path:
        raise ValueError('Activate this session first')
    with _journal.locked(path):
        tip, doc, pending = load(path)
        if pending or not 1 <= row_id <= len(doc['items']):
            raise ValueError('Choose an existing row in a verified ledger')
        row = doc['items'][row_id - 1]
        if share:
            import lat_ask
            if str(row_id) in row.get('blocks', {}):
                return  # `also_asked` keeps this block until the new question is answered too.
            if lat_ask.fields(lat_ask.decision(Path(workspace), identifier).read_text()).get('status') != 'pending':
                return  # Answered meanwhile, so the row may already be free again.
        if replaces:
            rebind(doc, row, replaces, identifier)
        elif (row['status'] in ('done', 'cancelled')
              or row['status'] == 'blocked' and (not row.get('blocks') or str(row_id) in row['blocks'])):
            raise ValueError('Choose an open, unblocked row')
        else:
            block(doc, row, identifier, identifier)
        doc['updated_at'] = now()
        _journal.append(path, tip, doc, 'rebind' if replaces else 'block')


def release_question(workspace, sid, row_id):
    """Unblock a row whose question the advisors settled before the user was asked (#975)."""
    path = current(workspace, sid)
    with _journal.locked(path):
        tip, doc, pending = load(path)
        if pending or not 1 <= row_id <= len(doc['items']):
            raise ValueError('Choose an existing row in a verified ledger')
        row = doc['items'][row_id - 1]
        key = row.get('blocks', {}).get(str(row_id), {}).get('decision')
        if not key or not settled(doc, key):
            raise ValueError(f"{key or row['blocked_reason'] or 'nothing'} blocks it")
        unblock(doc, row)
        doc['updated_at'] = now()
        _journal.append(path, tip, doc, 'unblock')


def rebind(doc, root, old, new):
    """Move a block from a withdrawn question to its replacement; the rows stay blocked."""
    key = str(root['id'])
    if root['status'] != 'blocked' or root.get('blocks', {}).get(key, {}).get('decision') != old:
        raise ValueError(f"Row {root['id']} is not blocked by {old}")
    for item in doc['items']:
        cause = item.get('blocks', {}).get(key)
        if cause and cause.get('decision') == old:
            cause.update(decision=new, reason=new)
            if item['blocked_reason'] == old:
                item['blocked_reason'] = new


def verified(path):
    _, doc, pending = load(path)
    if pending:
        raise ValueError('Unverified ledger. Use ledger show and confirm each row.')
    return doc


def read(path):
    with _journal.locked(path):
        return verified(path)


def tracker_repo(workspace):
    try:
        text = (Path(workspace) / 'docs/agents/issue-tracker.md').read_text()
    except (OSError, UnicodeError):
        return None
    if match := re.search(r'-R\s+`?([\w.-]+/[\w.-]+)', text):
        return match[1]


def triage_warning(workspace):
    repo = tracker_repo(workspace)
    if not repo:
        return
    query = f'repos/{repo}/issues?state=open&labels=needs-triage&sort=created&direction=asc&per_page=100'
    try:
        pages = subprocess.run(['gh', 'api', query, '--paginate', '--slurp'], cwd=workspace,
                               capture_output=True, timeout=30, check=True)
        issues = [item for page in json.loads(pages.stdout) for item in page if 'pull_request' not in item]
        if issues:
            oldest = issues[0]
            created = datetime.fromisoformat(oldest['created_at'].replace('Z', '+00:00'))
            days = (datetime.now(timezone.utc) - created).days
            print(f"本專案有 {len(issues)} 張待分流議題（needs-triage），最早的 "
                  f"[{repo}#{oldest['number']}]({oldest['html_url']}) 已開 {days} 天", file=sys.stderr)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        print('Warning: needs-triage backlog unavailable', file=sys.stderr)


def ticket_ref(workspace, ticket):
    match = re.fullmatch(r'(?:(?:([\w.-]+/[\w.-]+))?#)?([1-9]\d*)', ticket)
    if not match:
        raise ValueError('Give one ticket number, #N or owner/repo#N')
    repo, number = match.groups()
    return (repo or tracker_repo(workspace) or '').lower(), number


def ticket_keys(ticket, own):
    """The (repo, number) keys a ledger row's ticket text names; a bare number is `own`."""
    return {((repo or own).lower(), number) for repo, number in re.findall(
        r'(?<![\w&/])(?:([\w.-]+/[\w.-]+))?#?(\d+)\b', str(ticket))}


def same_ticket(doc, ticket):
    """Every row of the ticket(s), grouped the way the merge check groups them."""
    from lat_preauth import own_tracker
    own = own_tracker(Path(doc['workspace'])) or ''
    keys = ticket_keys(ticket, own)
    return [row for row in doc['items'] if keys & ticket_keys(row['ticket'], own)]


def tiny_base(repo, rows):
    """The base commit, by Git ancestry, that the tiny size check of a ticket starts from: the
    earliest of its impl rows, cancelled ones included, so no later base hides earlier code."""
    def git(*args):
        return subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True)
    bases = []
    for row in rows:
        if row.get('stage') == 'impl' and row.get('base_commit'):
            found = git('rev-parse', '--verify', f"{row['base_commit']}^{{commit}}")
            if found.returncode:
                raise ValueError(f"unreadable base commit {row['base_commit']}")
            bases.append(found.stdout.strip())
    for base in bases:
        if all(not git('merge-base', '--is-ancestor', base, other).returncode for other in bases):
            return base
    raise ValueError('the base commits of its impl rows are unrelated')


def leave_tiny(doc, number, reason, by):
    if not 1 <= number <= len(doc['items']):
        raise ValueError('Choose an existing row')
    if not reason.strip():
        raise ValueError('Give --reason TEXT')
    rows = [row for row in same_ticket(doc, doc['items'][number - 1]['ticket'])
            if row.get('tiny') and row['status'] != 'cancelled']
    if not rows:
        raise ValueError(f'The ticket of row {number} has no tiny row')
    for row in rows:
        row['tiny'] = False
        row.setdefault('history', []).append(dict(at=now(), action='leave-tiny', by=by, reason=reason.strip()))


def issue(workspace, ticket):
    repo, number = ticket_ref(workspace, ticket)
    try:
        command = ['gh', 'issue', 'view', number, '--json', 'body,state,labels']
        if repo:
            command += ['-R', repo]
        result = subprocess.run(command, cwd=workspace, text=True, capture_output=True,
                                timeout=15, check=True)
        data = json.loads(result.stdout)
        if isinstance(data, dict) and isinstance(data.get('body'), str):
            return data
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    print(f'Warning: tracker unavailable for {ticket}', file=sys.stderr)


CARD = ('model', 'branch', 'worktree', 'base-commit', 'owned-resources', 'live-actions',
        'preflight', 'visual-acceptance', 'full-suite', 'runs', 'temp-paths', 'tag')
STAGES = 'impl review qa-draft qa merge spec-review research advisor other'.split()
KINDS = ('file', 'commit', 'gate')


def add(doc, args, split_at=None):
    data = issue(doc['workspace'], args.ticket)
    if data and not re.search(r'^\s*- \[ \]\s+\S', data['body'], re.M):
        raise ValueError('Add a - [ ] acceptance criterion to the ticket first')
    items = len(re.findall(r'^\s*- \[[ xX]\]\s+\S', data['body'], re.M)) if data else 0
    if split_at and items > split_at:
        print(f'Warning: {args.ticket} has {items} acceptance items (over {split_at}). '
              'Consider splitting it into smaller tickets before implementation.', file=sys.stderr)
    if any(dep < 1 or dep >= doc['next_id'] for dep in args.depends):
        raise ValueError('Choose existing dependency IDs')
    if args.tiny and getattr(args, 'recover', None) is None:
        normal = [row['id'] for row in same_ticket(doc, args.ticket) if row['status'] != 'cancelled'
                  and not row.get('tiny') and row['stage'] in ('impl', 'qa', 'qa-draft')]
        if normal:
            raise ValueError(f'{args.ticket} is already on the normal flow (rows {normal}): '
                             'add this row without --tiny, then have it reviewed and QA\'d')
    fields = {key.replace('-', '_'): getattr(args, key.replace('-', '_')) for key in CARD}
    row = dict(id=doc['next_id'], ticket=args.ticket, agent=args.agent, stage=args.stage,
               status='assigned' if args.agent else 'unassigned', assigned_at=now(),
               started_at=None, estimate=None, deadline=None, blocked_reason=None,
               blocked_from=None, progress='', history=[], depends_on=args.depends,
               evidence_kinds=args.evidence, evidence={}, files=args.files, tiny=args.tiny, **fields)
    for dep in args.depends:
        for key, cause in doc['items'][dep - 1].get('blocks', {}).items():
            row.setdefault('blocks', {})[key] = cause
            row.update(blocked_from=row['blocked_from'] or row['status'], status='blocked',
                       blocked_reason=cause['reason'])
    doc['items'].append(row)
    doc['next_id'] += 1
    print(row['id'])


def verify(doc, row):
    for kind in set(row['evidence_kinds']) | set(row['evidence']):
        values = row['evidence'].get(kind)
        if not values:
            raise ValueError(f"Row {row['id']} needs --{kind} evidence")
        for value in values:
            if kind == 'file':
                path = Path(doc['workspace']) / value
                ok = path.is_file() and path.stat().st_size
            elif kind == 'commit':
                present = row['worktree'] and Path(row['worktree']).is_dir()
                repo = row['worktree'] if present else doc['workspace']
                branches = [doc.get('integration_branch') or 'HEAD']
                if row['branch'] and (present or not row['worktree']):
                    branches.append('refs/heads/' + row['branch'])
                ok = re.fullmatch('[a-fA-F0-9]{7,64}', value) and any(
                    subprocess.run(['git', 'merge-base', '--is-ancestor', value, branch],
                                   cwd=repo, capture_output=True).returncode == 0 for branch in branches)
            else:
                gate = Path.home() / '.agents/skills/three-tier-testing/scripts/suite-gate.py'
                result = subprocess.run([sys.executable, gate, 'status', '--json', '--fingerprint', value],
                                        capture_output=True, cwd=doc['workspace'])
                records = json.loads(result.stdout)['records'] if not result.returncode else []
                latest = next((r for r in reversed(records) if r.get('fingerprint') == value), {})
                ack = any(value in r['rerun_acks'] for r in doc['reviews'] if r['row'] == row['id'])
                ok = (latest.get('exit_code') == 0 and not latest.get('content_changed')
                      and (not latest.get('rerun_only') or ack))
            if not ok:
                raise ValueError(f"Row {row['id']} has invalid {kind} evidence: {value}")


def tiny_exempt(doc, row):
    commits = row['evidence'].get('commit', [])
    return row['tiny'] and row['evidence'].get('gate') and len(commits) == 1 and any(
        r['row'] == row['id'] and (tiny := r.get('tiny')) and not tiny['files']['code']
        and tiny['commit'].startswith(commits[0]) for r in doc['reviews'])


def check(doc):
    errors = []
    covered = set()
    for row in doc['items']:
        if row['status'] == 'cancelled':
            continue
        if row['status'] != 'done':
            errors.append(f"unfinished row {row['id']} {row['status']} {row['blocked_reason'] or ''}")
            if hint := misplaced(doc, row):
                errors.append(hint)
        else:
            try:
                verify(doc, row)
            except (ValueError, OSError) as error:
                errors.append(str(error))
        if row['stage'] in ('qa', 'qa-draft'):
            covered.add(ticket_ref(doc['workspace'], row['ticket']))
    for row in doc['items']:
        if row['stage'] != 'impl' or row['status'] == 'cancelled':
            continue
        if ticket_ref(doc['workspace'], row['ticket']) in covered:
            continue
        if not tiny_exempt(doc, row):
            option = ' or confirm a docs/test-only tiny change' if row.get('tiny') else ''
            errors.append(f"Add a QA draft or QA row for {row['ticket']}{option}")
    if errors:
        raise ValueError('\n'.join(errors))


def misplaced(doc, row):
    """How to recover a question this row waits on that the user cannot answer (#946)."""
    lat_ask = sys.modules.get('lat_ask')
    if not lat_ask:
        return None
    workspace, sid = Path(doc['workspace']), doc['session_id']
    key = row.get('blocks', {}).get(str(row['id']), {}).get('decision')
    if not key:
        return None
    try:
        data = lat_ask.fields(lat_ask.decision(workspace, key).read_text())
        if data.get('session') != sid:
            return None
        if data.get('status') == 'withdrawn':
            return f"{key} was withdrawn: ask its replacement with ask --row {row['id']} --replaces {key}"
        if lat_ask.voting(data):
            return f'The advisors are voting on {key}; it is settled or goes to the user without you'
        if data.get('status') != 'pending' or lat_ask.on_panel(workspace, sid, key, doc.get('orchestrator')):
            return None
    except (OSError, ValueError):
        return None
    return f"{key} is not on the controller's panel: the controller runs ask --publish {key}"


def warnings(doc):
    triage_warning(doc['workspace'])
    for ticket in dict.fromkeys(r['ticket'] for r in doc['items']):
        data = issue(doc['workspace'], ticket)
        if data and str(data.get('state')).lower() == 'open':
            print(f'Warning: tracker ticket {ticket} is open', file=sys.stderr)
        elif data:
            labels = data.get('labels')
            stale = {str(label.get('name')) for label in labels if isinstance(label, dict)} if isinstance(labels, list) else set()
            stale &= {'needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human'}
            if stale:
                print(f'Warning: remove {sorted(stale)} from closed ticket {ticket}', file=sys.stderr)


def escalate(doc, row, finding):
    # The question goes on the controller's panel even when an executor records the review (#946).
    import lat_ask
    return lat_ask.escalate(Path(doc['workspace']), doc['session_id'], row, finding, doc.get('orchestrator'))


def answered(doc, key):
    workspace, sid = Path(doc['workspace']), doc['session_id']
    if ask := sys.modules.get('lat_ask'):
        return ask.answered(workspace, sid, key)
    text = (workspace / '.lat/decisions' / f'{key}.md').read_text()
    return (f'- session: {sid}\n' in text and '- status: answered\n' in text
            and '\n## 答覆（r1，' in text and re.search(r'^- 答覆：\S', text, re.M))


def settled(doc, key):
    """Advisors settled this question. It blocked the row only while they voted; `ask --reopen` blocks it again."""
    ask = sys.modules.get('lat_ask')
    path = ask and ask.decision(Path(doc['workspace']), key)
    data = ask.fields(path.read_text()) if path and path.exists() else {}
    return data.get('session') == doc['session_id'] and data.get('status') == 'advisor-resolved'


def also_asked(doc, row):
    """Other questions of this round still open on a row that one question already blocks."""
    ask = sys.modules.get('lat_ask')
    path = current(doc['workspace'], doc['session_id'])
    if not ask or not path:
        return []
    cause = row.get('blocks', {}).get(str(row['id']), {}).get('decision')
    where = (path.stem.rsplit('-r', 1)[1], str(row['id']))
    return [key for key, data in ask.records(Path(doc['workspace']), doc['session_id'])
            if data.get('status') == 'pending' and key != cause
            and (data.get('blocked-round'), data.get('blocked-row')) == where]


def block(doc, root, reason, decision=None):
    affected = {root['id']}
    for item in doc['items']:
        if item['id'] in affected or affected.intersection(item['depends_on']):
            affected.add(item['id'])
            if item['status'] in ('done', 'cancelled'):
                continue
            item.setdefault('blocks', {})[str(root['id'])] = dict(reason=reason, decision=decision)
            if item['status'] != 'blocked':
                item['blocked_from'] = item['status']
            item.update(status='blocked', blocked_reason=reason)


def check_overlap(doc, row, *, dispatch=False):
    def paths(item):
        return {(Path(doc['workspace']) / name).resolve() for name in item['files']}

    busy = set()
    for other in doc['items']:
        if other is row or other['status'] in ('done', 'cancelled'):
            continue
        if other['status'] == 'in_progress' or dispatch:
            busy.update(paths(other))
    overlap = paths(row) & busy
    if overlap:
        raise ValueError('Overlapping files: ' + ', '.join(map(str, sorted(overlap))))


def unblock(doc, row):
    key = str(row['id'])
    cause = row.get('blocks', {}).get(key)
    if not cause:
        raise ValueError('Unblock the root row that caused the block')
    if cause['decision'] and not answered(doc, cause['decision']) and not settled(doc, cause['decision']):
        raise ValueError(f"Wait for a human answer to {cause['decision']}")
    if also := also_asked(doc, row):
        raise ValueError(f"Wait for an answer to {', '.join(also)}")
    release(doc, key)


def withdrawn(doc, row):
    """Every block on this row waits on a question the user withdrew, so nobody can answer it."""
    def gone(key):
        lat_ask = sys.modules.get('lat_ask')
        if not lat_ask:
            return False
        try:
            data = lat_ask.fields(lat_ask.decision(Path(doc['workspace']), key).read_text())
        except (OSError, ValueError):
            return False
        return data.get('session') == doc['session_id'] and data.get('status') == 'withdrawn'
    causes = row.get('blocks', {}).values()
    return bool(causes) and all(cause.get('decision') and gone(cause['decision']) for cause in causes)


def release(doc, key):
    for item in doc['items']:
        if item.get('blocks', {}).pop(key, None):
            if item['blocks']:
                item['blocked_reason'] = next(iter(item['blocks'].values()))['reason']
            else:
                if item['blocked_from'] == 'in_progress':
                    check_overlap(doc, item)
                item.update(status=item['blocked_from'], blocked_from=None, blocked_reason=None)


def candidate(doc, row):
    repo = row['worktree'] or doc['workspace']
    ref = 'HEAD' if row['worktree'] else row['branch'] or 'HEAD'
    return subprocess.run(['git', 'rev-parse', '--verify', f'{ref}^{{commit}}'],
                          cwd=repo, capture_output=True, text=True).stdout.strip() or None


def independent(row, reviewer):
    return bool(reviewer.strip().lstrip('@')) and (
        reviewer.strip().lstrip('@').split('-')[-1] != row['agent'].lstrip('@').split('-')[-1])


def reviewed(doc, row, commit):
    return any(r['row'] == row['id'] and independent(row, r['reviewer'])
               and (not commit or r['final'] and (r.get('commit') or '').startswith(commit))
               for r in doc['reviews'])


def review(doc, row, args):
    if args.action == 'review-result' and (not args.reviewer.strip() or
            row['stage'] == 'impl' and not independent(row, args.reviewer)):
        raise ValueError('Use an independent reviewer other than the implementer')
    sha = candidate(doc, row) if row['stage'] == 'impl' and args.action == 'review-result' else None
    for finding in args.finding:
        level, _, description = finding.partition(':')
        if level not in ('甲', '乙', '丙') or not description.strip():
            raise ValueError('Use --finding 甲|乙|丙:description')
        stage = 'review' if args.action == 'review-result' else row['stage']
        fields = dict(row=row['id'], stage=stage, level=level, description=description,
                      resolution=None, final=getattr(args, 'final', False), commit=sha)
        reporter = getattr(args, 'reviewer', args.by).strip()
        match = next((p for p in doc['problems'] if fields.items() <= p.items()), None)
        if not match:
            doc['problems'].append(dict(fields, id=len(doc['problems']) + 1, reporters=[reporter]))
        elif reporter not in match['reporters']:
            match['reporters'].append(reporter)
    if args.action == 'problem':
        return
    result = dict(row=row['id'], reviewer=args.reviewer.strip(), findings=args.finding,
                  clean=args.clean, final=args.final, decision=None, at=now())
    result['rerun_acks'] = args.rerun_ack
    if args.tiny_confirm:
        if not (row['tiny'] and args.clean and row['base_commit']):
            raise ValueError('Confirm a tiny row with --base-commit and a clean review')
        size = sys.modules.get('lat_preauth_size')
        if not size:
            raise ValueError('Install the LAT 2 tiny check before confirming')
        repo = row['worktree'] or doc['workspace']
        tiny = size.tiny_check(repo, tiny_base(repo, same_ticket(doc, row['ticket'])),
                               'HEAD' if row['worktree'] else row['branch'] or 'HEAD',
                               doc.get('integration_branch'))
        if tiny['problems'] or (tiny['hints'] and not args.tiny_hints):
            raise ValueError(f"Review tiny limits and give --tiny-hints: {tiny['problems']} {tiny['hints']}")
        result['tiny'] = dict(tiny, commit=tiny['head'], hints_note=args.tiny_hints)
    if row['stage'] == 'impl':
        result['commit'] = sha
        if args.tiny_confirm:
            result.update(final=True, commit=result['tiny']['commit'])
    doc['reviews'].append(result)
    rounds = [r for r in doc['reviews'] if r['row'] == row['id']]
    if row['stage'] == 'impl':
        rounds = [r for r in rounds if r['final']]
    blocking = [r for r in rounds if any(f.startswith(('甲:', '乙:')) for f in r['findings'])]
    count = len(rounds if row['stage'] == 'spec-review' else blocking)
    if row['stage'] == 'impl':
        count = len({r.get('commit') or r['at'] for r in blocking})
    if result in blocking and count >= 3:
        result['decision'] = escalate(doc, row, '\n'.join(args.finding))
        block(doc, row, result['decision'], result['decision'])
        print(f"DECIDE: {result['decision']} r1")


def transition(doc, args):
    if not 1 <= args.row <= len(doc['items']):
        raise ValueError('Choose an existing row')
    row = doc['items'][args.row - 1]
    action = args.action
    if row['status'] == 'blocked' and action == 'cancel' and withdrawn(doc, row):
        # Cancelling drops this row's work and never answers the question. Rows this row's own
        # question blocked stop waiting; a block from another row stays on that row.
        # The cancelled row resumes nothing, so neither it nor its files count in overlap checks.
        own = row['blocks'].pop(str(row['id']), None)
        row['blocks'].clear()
        if own:
            release(doc, str(row['id']))
        row.update(status=row['blocked_from'], blocked_from=None, blocked_reason=None)
    if row['status'] in ('done', 'cancelled') or row['status'] == 'blocked' and action != 'unblock':
        raise ValueError(f"Row {args.row} is {row['status']} {row['blocked_reason'] or ''}")
    if action == 'start':
        if row['status'] == 'in_progress':
            raise ValueError('Already started')
        if any(doc['items'][i - 1]['status'] != 'done' for i in row['depends_on']):
            raise ValueError('Finish dependencies first')
        check_overlap(doc, row)
        if row['agent'] and row['agent'] != args.by:
            raise ValueError(f"Assigned to {row['agent']}")
        if row['stage'] == 'qa':
            row['candidate'] = candidate(doc, row)
        row.update(status='in_progress', agent=args.by, started_at=now())
        if args.eta:
            match = re.fullmatch(r'\+(\d+)([mhd])', args.eta)
            if not match:
                raise ValueError('Give --eta +30m, +2h or +1d')
            eta = datetime.now(timezone.utc) + timedelta(minutes=int(match[1]) * dict(m=1, h=60, d=1440)[match[2]])
            row.update(estimate=eta.isoformat(), deadline=(eta + timedelta(hours=1)).isoformat())
    elif action == 'cancel':
        row.update(status='cancelled', cancel_reason=args.reason)
    elif action == 'block':
        block(doc, row, args.reason)
    elif action == 'unblock':
        unblock(doc, row)
    elif row['status'] != 'in_progress':
        raise ValueError('Start this row first')
    elif action == 'done':
        if row['agent'] != args.by:
            raise ValueError(f"Assigned to {row['agent']}")
        if row['stage'] == 'impl':
            if not args.commit:
                row['candidate'] = candidate(doc, row)
            commits = args.commit or [row['candidate']]
            if not all(reviewed(doc, row, sha) for sha in commits):
                raise ValueError('Record an independent review-result --final for this commit first')
            if any(p['row'] == row['id'] and p['level'] in ('甲', '乙') and not p['resolution']
                   and p.get('final') and any(not sha or (p.get('commit') or '').startswith(sha)
                                              for sha in commits)
                   for p in doc['problems']):
                raise ValueError('Resolve blocking final review findings before done')
        row.update(evidence={k: getattr(args, k) for k in KINDS if getattr(args, k)})
        verify(doc, row)
        row.update(status='done', done_at=now())
    else:
        review(doc, row, args)
    row['history'].append(dict(at=now(), action=action, by=args.by))


def command(args):
    path = args.ledger
    if not path:
        session = session_path(args.client, os.environ.get(CLIENTS[args.client]))
        record = json.loads(session.read_text())
        if args.action == 'add' and args.recover is None and record['status'] == 'inactive':
            from lat_dispatch import controller
            record = controller(args.client)
        path = Path(record['ledger'])
        args.by = args.by or record['agent']
    if not args.by and args.action not in ('show', 'check'):
        raise ValueError('Give --by NAME or use the active controller session')
    with _journal.locked(path):
        tip, doc, pending = load(path)
        if args.action == 'show':
            print(path.read_text(), end='')
            return
        if pending:
            if args.action == 'add' and args.recover == doc['next_id'] and args.recover in pending['rows']:
                add(doc, args)
                pending.setdefault('restored', []).append(doc['items'][-1])
                return _journal.confirm(path, doc, pending, args.recover, 're-registered', args.by)
            if args.action != 'confirm':
                raise ValueError(f"Unverified ledger {pending}. Use ledger confirm ID --reason TEXT per row")
            if args.row >= doc['next_id']:
                raise ValueError(f"Re-register lost rows in order with ledger add --recover {doc['next_id']} --ticket ... --stage ...")
            if args.row > 0 and doc['items'][args.row - 1]['status'] == 'done':
                row = doc['items'][args.row - 1]
                replacements = {k: getattr(args, k) for k in KINDS if getattr(args, k)}
                if replacements:
                    row['evidence'].update(replacements)
                    pending.setdefault('replacements', {})[str(args.row)] = row['evidence']
                verify(doc, row)
            return _journal.confirm(path, doc, pending, args.row, args.reason, args.by)
        if args.action == 'confirm' or getattr(args, 'recover', None) is not None:
            raise ValueError('Nothing to confirm')
        if args.action == 'check':
            return check(doc)
        if args.action == 'add':
            add(doc, args)
        elif args.action == 'leave-tiny':
            leave_tiny(doc, args.row, args.reason, args.by)
        elif args.action == 'problem-update':
            if not 1 <= args.id <= len(doc['problems']) or not (args.withdrawn or args.superseded or '').strip():
                raise ValueError('Give an existing problem ID and a reason')
            problem = doc['problems'][args.id - 1]
            if problem['resolution']:
                raise ValueError('Problem already resolved')
            problem['resolution'] = dict(status='withdrawn' if args.withdrawn else 'superseded',
                                         reason=args.withdrawn or args.superseded, by=args.by, at=now())
        else:
            transition(doc, args)
        doc['updated_at'] = now()
        _journal.append(path, tip, doc, args.action)


def register(groups):
    root = groups.add_parser('ledger', help=__doc__)
    root.set_defaults(func=command)
    actions = root.add_subparsers(dest='action', required=True)
    new = actions.add_parser('add')
    new.add_argument('--ticket', required=True)
    new.add_argument('--stage', required=True, choices=STAGES)
    new.add_argument('--agent')
    new.add_argument('--recover', type=int, help='Re-register a lost row by ID')
    new.add_argument('--depends', type=int, nargs='+', default=[])
    new.add_argument('--files', nargs='+', default=[])
    new.add_argument('--tiny', action='store_true')
    new.add_argument('--evidence', nargs='+', choices=KINDS, default=['file'])
    for key in CARD:
        new.add_argument('--' + key)
    actions.add_parser('show')
    actions.add_parser('check')
    confirm = actions.add_parser('confirm', help='Reconfirm the displayed surviving state of a row')
    confirm.add_argument('row', type=int)
    confirm.add_argument('--reason', required=True)
    for kind in KINDS:
        confirm.add_argument('--' + kind, action='append', help='Replace missing evidence')
    for name in ('start', 'done', 'block', 'unblock', 'cancel'):
        action = actions.add_parser(name)
        action.add_argument('row', type=int)
        if name in ('block', 'cancel'):
            action.add_argument('--reason', required=True)
        if name == 'start':
            action.add_argument('--eta')
        if name == 'done':
            for kind in KINDS:
                action.add_argument('--' + kind, action='append')
    leave = actions.add_parser('leave-tiny', help="Move a tiny row's whole ticket to the normal flow")
    leave.add_argument('row', type=int)
    leave.add_argument('--reason', required=True)
    update = actions.add_parser('problem-update')
    update.add_argument('id', type=int)
    resolution = update.add_mutually_exclusive_group(required=True)
    resolution.add_argument('--withdrawn', metavar='REASON')
    resolution.add_argument('--superseded', metavar='REASON')
    for name in ('problem', 'review-result'):
        action = actions.add_parser(name)
        action.add_argument('--row', type=int, required=True)
        outcome = action.add_mutually_exclusive_group(required=True)
        outcome.add_argument('--finding', action='append', default=[])
        if name == 'review-result':
            action.add_argument('--reviewer', required=True)
            action.add_argument('--final', action='store_true')
            action.add_argument('--tiny-confirm', action='store_true')
            action.add_argument('--tiny-hints')
            action.add_argument('--rerun-ack', action='append', default=[])
            outcome.add_argument('--clean', action='store_true')
    for action in actions.choices.values():
        action.add_argument('--by', default=os.environ.get('HCOM_INSTANCE_NAME'))
        action.add_argument('--ledger', type=Path)
        action.add_argument('--client', choices=CLIENTS, default='codex')
