"""Work ledger and delivery checks."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shlex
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


def align_branch(doc, reason, by):
    """Drop the branch this ledger names, so it inherits the project's setting."""
    if not reason.strip():
        raise ValueError('Give --reason TEXT')
    if by != doc['orchestrator']:
        raise ValueError(f"Only the controller {doc['orchestrator']} aligns the integration branch")
    if not doc.get('integration_branch'):
        raise ValueError('This ledger names no integration branch; it already inherits the project setting')
    doc['history'].append(dict(at=now(), action='align-branch', by=by, reason=reason.strip(),
                               integration_branch=doc['integration_branch']))
    doc['integration_branch'] = None


def inherited_branch(doc):
    """The integration branch this ledger names or inherits; ValueError when settings disagree."""
    import lat_preauth
    layers = lat_preauth.load_layers(Path(doc['workspace']))[0]
    return (lat_preauth.with_branch(doc, layers)).get('integration_branch')


def issue(workspace, ticket):
    repo, number = ticket_ref(workspace, ticket)
    try:
        command = ['gh', 'issue', 'view', number, '--json', 'body,state,labels,title']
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
COMMIT_ID = re.compile('[a-fA-F0-9]{7,64}')
# Review and QA reports have their own required formats (findings table, result per requirement).
SPLIT_REPORT_STAGES = ('impl', 'research', 'other')
REPORT_HEADINGS = ('. Give it two headings: `## Observed` (each line with the command, file:line or screenshot '
                   'that showed it) and `## Inferred` (causes and conclusions you did not see directly, each with '
                   'the check that would disprove it; `none` if empty)')


def add(doc, args, split_at=None, announce=True):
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
    mine = [r for r in same_ticket(doc, args.ticket) if r['stage'] == 'impl' and r['status'] != 'cancelled']
    fields = {key.replace('-', '_'): getattr(args, key.replace('-', '_')) for key in CARD}
    if args.stage == 'review' and mine and all(r.get('tiny') for r in mine):
        fields['tiny_impl'] = mine[-1]['id']
    row = dict(id=doc['next_id'], ticket=args.ticket, agent=args.agent, stage=args.stage,
               status='assigned' if args.agent else 'unassigned', assigned_at=now(),
               started_at=None, estimate=None, deadline=None, blocked_reason=None,
               blocked_from=None, progress='', history=[], depends_on=args.depends,
               evidence_kinds=args.evidence, evidence={}, files=args.files, tiny=args.tiny,
               title=(data or {}).get('title'), **fields)
    for dep in args.depends:
        for key, cause in doc['items'][dep - 1].get('blocks', {}).items():
            row.setdefault('blocks', {})[key] = cause
            row.update(blocked_from=row['blocked_from'] or row['status'], status='blocked',
                       blocked_reason=cause['reason'])
    doc['items'].append(row)
    doc['next_id'] += 1
    if announce:
        print(row['id'])
    return data  # the ticket as read, so a caller does not ask the tracker again


def gone_files(doc, row):
    return [value for value in row['evidence'].get('file', []) if not (Path(doc['workspace']) / value).exists()]


def replace_command(row, pairs):
    swaps = ' '.join(f'--replace-file {shlex.quote(old)} {shlex.quote(new)}' for old, new in pairs)
    return f"ledger amend {row['id']} {swaps} --reason WHY"


def replace_commit_command(row, old):
    return f"ledger amend {row['id']} --replace-commit {shlex.quote(old)} NEW --reason WHY"


def commit_context(doc, row, *, require_integration=False):
    present = row['worktree'] and Path(row['worktree']).is_dir()
    repo = row['worktree'] if present else doc['workspace']
    try:
        import lat_preauth
        named = lat_preauth.integration_branch(doc, lat_preauth.load_layers(Path(doc['workspace']))[0])
    except Exception:  # noqa: BLE001 - unreadable settings leave the old evidence check in place
        if require_integration:
            raise
        named = None
    branches = [named[0] if named else 'HEAD']
    if row['branch'] and (present or not row['worktree']):
        branches.append('refs/heads/' + row['branch'])
    elif present:  # a detached QA checkout, before the merge: what it holds or started on
        branches += ['HEAD', *filter(None, [row.get('candidate')])]
    return repo, named, branches


def commit_reachable(repo, value, branches):
    return COMMIT_ID.fullmatch(value) and any(
        subprocess.run(['git', 'merge-base', '--is-ancestor', value, branch],
                       cwd=repo, capture_output=True).returncode == 0 for branch in branches)


def verify(doc, row):
    for kind in set(row['evidence_kinds']) | set(row['evidence']):
        values = row['evidence'].get(kind)
        if not values:
            raise ValueError(f"Row {row['id']} needs --{kind} evidence")
        for index, value in enumerate(values):
            why = ''
            if kind == 'file':
                path = Path(doc['workspace']) / value
                ok = path.is_file() and path.stat().st_size
                if row['status'] == 'done' and not path.exists():
                    why = (': it is gone. Replace every gone file in one command: '
                           + replace_command(row, [(gone, 'NEW') for gone in gone_files(doc, row)]))
            elif kind == 'commit':
                repo, named, branches = commit_context(doc, row)
                ok = commit_reachable(repo, value, branches)
                if not ok and not COMMIT_ID.fullmatch(value):
                    why = ': give a commit ID of 7 to 64 hex characters'
                elif not ok and named:
                    why = (f': it is not on `{named[0]}`, the integration branch, or anything else this row '
                           f'is checked against in {repo}')
                    if row['status'] == 'done' and row['stage'] != 'impl':
                        why += (f'. If rebased, run `{replace_commit_command(row, value)}` and repeat '
                                '--replace-commit for each stale commit')
                elif not ok:
                    here = subprocess.run(['git', 'branch', '--show-current'], cwd=repo,
                                          capture_output=True, text=True).stdout.strip() or 'a detached HEAD'
                    why = (': neither the ledger nor .lat/preauth.toml names an integration branch, so the '
                           f'commit was looked for on the current branch of {repo} ({here}) and is not there')
            else:
                gate = Path.home() / '.agents/skills/three-tier-testing/scripts/suite-gate.py'
                result = subprocess.run([sys.executable, gate, 'status', '--json', '--fingerprint', value],
                                        capture_output=True, cwd=doc['workspace'])
                shown = json.loads(result.stdout) if not result.returncode else {'records': []}
                # `evidence` has the newest result of each content; `records` is a page to look at, where
                # reuse notes push an older pass out. An installed gate from before has only that page.
                records = shown.get('evidence', shown['records'])
                found = {r['fingerprint'] for r in records if len(value) >= 12
                         and str(r.get('fingerprint') or '').startswith(value)}
                # The gate prints the first 12 characters; the row keeps the whole fingerprint.
                value = values[index] = found.pop() if len(found) == 1 else value
                latest = next((r for r in reversed(records) if r.get('fingerprint') == value), {})
                ack = any(value in r['rerun_acks'] for r in doc['reviews'] if r['row'] == row['id'])
                missing = latest.get('evidence_missing') or []
                ok = (latest.get('exit_code') == 0 and not latest.get('content_changed') and not missing
                      and latest.get('passed', True) is True
                      and (not latest.get('rerun_only') or ack))
                why = (': several gate records start with it, give more characters' if found
                       else ': no gate record of this project has that fingerprint (give at least its first '
                            '12 characters, as suite-gate.py status prints them)' if not latest
                       else f": that run failed with exit code {latest.get('exit_code')}"
                       if latest.get('exit_code') != 0
                       else f": its record lacks {', '.join(missing)}, so it proves no pass; run the gate again" if missing
                       else ': files changed after that run, run the gate again' if latest.get('content_changed')
                       else ': that run is no pass the gate would reuse, run the gate again'
                       if latest.get('passed', True) is not True
                       else ': that run only repeated failed tests; the reviewer accepts it with '
                            f"ledger review-result --row {row['id']} --rerun-ack {value}")
            if not ok:
                raise ValueError(f"Row {row['id']} has invalid {kind} evidence: {value}{why}")


def keep_one_of_each(row):
    """Drop repeated evidence, first one kept; run after verify, which writes gate prefixes out in full."""
    row['evidence'] = {kind: list(dict.fromkeys(values)) for kind, values in row['evidence'].items()}


def split_report(row):
    """A worker report keeps what was seen apart from what was concluded (retro #190, #517)."""
    if row.get('stage') not in SPLIT_REPORT_STAGES or not row.get('brief'):
        return
    report = Path(row['brief'] + '.report.md')
    if not report.is_file():
        return
    text = report.read_text(errors='replace')
    missing = [name for name in ('Observed', 'Inferred') if not re.search(rf'^#+ *{name}\b', text, re.M)]
    if missing:
        raise ValueError(f"Add a '## {missing[0]}' heading to {report}: Observed lists what you saw with its "
                         "command or file:line, Inferred lists conclusions you did not see directly "
                         "(write none if there are none). Then run this command again.")


def tiny_exempt(doc, row):
    commits = row['evidence'].get('commit', [])
    return row['tiny'] and row['evidence'].get('gate') and len(commits) == 1 and any(
        r['row'] == row['id'] and (tiny := r.get('tiny')) and not tiny['files']['code']
        and tiny['commit'].startswith(commits[0]) for r in doc['reviews'])


def qa_gaps(doc, number=None):
    """Done QA rows that ended with FAIL or UNPROVEN and carry no user waiver (retro B02)."""
    latest = {ticket_ref(doc['workspace'], row['ticket']): row for row in doc['items']
              if row['stage'] == 'qa' and row['status'] == 'done'}  # a later QA of the ticket replaces an earlier one
    return [row for (_, ticket), row in latest.items()
            if not row.get('qa_waiver') and number in (None, ticket)
            and (row.get('qa_counts') or {}).get('fail', 0) + (row.get('qa_counts') or {}).get('unproven', 0)]


def qa_gap_text(row):
    counts = row['qa_counts']
    return f"QA row {row['id']} for {row['ticket']} ended with {counts['fail']} FAIL and {counts['unproven']} UNPROVEN"


def names_ticket(path, number):
    """Whether a decision record names ticket N (#N, N 號, issue N), so an answer about one ticket
    cannot waive another."""
    from lat_ask import named
    try:
        return named(Path(path).read_text(), number)
    except (OSError, UnicodeError):
        return False


def qa_waive(doc, row, basis):
    from lat_preauth import prior_promise_problem, shared_lat_dir
    decisions = shared_lat_dir(doc['workspace']) / 'decisions'
    number = ticket_ref(doc['workspace'], row['ticket'])[1]
    if row not in qa_gaps(doc):
        raise ValueError(f"Row {row['id']} is not a done QA row with FAIL or UNPROVEN left")
    if problem := prior_promise_problem(basis, decisions):
        raise ValueError(problem)
    if not names_ticket(decisions / f"{basis.split(' r')[0]}.md", number):
        raise ValueError(f"{basis} does not mention #{number}. Ask the user about this ticket's unproven "
                         f"items with ask --row {row['id']} (or revise the card to name #{number}), then "
                         'cite that decision')
    row['qa_waiver'] = basis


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
            return f"{key} was withdrawn: {lat_ask.row_remedy(workspace, key, {'blocked-row': str(row['id']), **data})}"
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
            item.update(status='blocked', blocked_reason=reason, blocked_changed_at=now())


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
    if cause['decision'] and withdrawn(doc, dict(blocks={key: cause})):
        raise ValueError(f"{cause['decision']} is no answer. {misplaced(doc, row)}")
    if cause['decision'] and not answered(doc, cause['decision']) and not settled(doc, cause['decision']):
        raise ValueError(f"Wait for a human answer to {cause['decision']}")
    if also := also_asked(doc, row):
        raise ValueError(f"Wait for an answer to {', '.join(also)}")
    release(doc, key)


def withdrawn(doc, row):
    """Every block on this row waits on a withdrawn question, so nobody can answer it."""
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
                item.update(status=item['blocked_from'], blocked_from=None, blocked_reason=None,
                            blocked_changed_at=now())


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
    if getattr(args, 'commit', None) and not sha:
        raise ValueError('--commit is only read on an implementation row whose branch or worktree can be read; '
                         'leave it out')
    if sha and getattr(args, 'commit', None):
        # The branch may have moved since the review: bind the record to what was read.
        repo = row['worktree'] or doc['workspace']
        named = subprocess.run(['git', 'rev-parse', '--verify', f'{args.commit}^{{commit}}'], cwd=repo,
                               capture_output=True, text=True).stdout.strip()
        if not named or subprocess.run(['git', 'merge-base', '--is-ancestor', named, sha], cwd=repo,
                                       capture_output=True).returncode:
            raise ValueError(f'--commit {args.commit} is not a commit of this row (its branch is at {sha[:12]})')
        if row['base_commit'] and not subprocess.run(
                ['git', 'merge-base', '--is-ancestor', named, row['base_commit']], cwd=repo,
                capture_output=True).returncode:
            raise ValueError(f'--commit {args.commit} is not newer than the base this row started from '
                             f"({row['base_commit'][:12]}): it holds none of the row's changes")
        sha = named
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
                  clean=args.clean, final=args.final, at=now())
    result['rerun_acks'] = args.rerun_ack
    if args.tiny_confirm:
        if not (row['tiny'] and args.clean and row['base_commit']):
            raise ValueError('Confirm a tiny row with --base-commit and a clean review')
        size = sys.modules.get('lat_preauth_size')
        if not size:
            raise ValueError('Install the LAT 2 tiny check before confirming')
        repo = row['worktree'] or doc['workspace']
        tiny = size.tiny_check(repo, tiny_base(repo, same_ticket(doc, row['ticket'])),
                               sha if getattr(args, 'commit', None)
                               else 'HEAD' if row['worktree'] else row['branch'] or 'HEAD',
                               inherited_branch(doc))
        if tiny['problems'] or (tiny['hints'] and not args.tiny_hints):
            raise ValueError(f"Review tiny limits and give --tiny-hints: {tiny['problems']} {tiny['hints']}")
        result['tiny'] = dict(tiny, commit=tiny['head'], hints_note=args.tiny_hints)
    if row['stage'] == 'impl':
        result['commit'] = sha
        if args.tiny_confirm:
            result.update(final=True, commit=result['tiny']['commit'])
    doc['reviews'].append(result)
    stage = row['stage']
    if stage not in ('impl', 'spec-review'):
        return
    rounds = [r for r in doc['reviews'] if r['row'] == row['id']]
    if stage == 'impl':
        rounds = [r for r in rounds if r['final']]
    blocking = [r for r in rounds if any(f.startswith(('甲:', '乙:')) for f in r['findings'])]
    if not blocking or blocking[-1] is not result:
        return
    count = len(rounds)
    if stage == 'impl':
        commit = result.get('commit')
        previous = {r['commit'] for r in blocking[:-1] if r.get('commit')}
        if not commit or commit in previous:
            return
        count = len(previous) + 1
    if count >= 3 and count % 3 == 0:
        print(f"第 {row['id']} 列（票號 {row['ticket']}，{stage}）第 {count} 輪審查仍有甲或乙級問題。"
              "此列未鎖定，可以繼續修復。\n"
              "主控若要發起參謀投票或詢問使用者，可參考下列指令。\n"
              f"  lat.py ask --category other --subject none --row {row['id']} --authority '...'")


def eta_fields(text):
    match = re.fullmatch(r'\+(\d+)([mhd])', text)
    if not match:
        raise ValueError('Give --eta +30m, +2h or +1d')
    eta = datetime.now(timezone.utc) + timedelta(minutes=int(match[1]) * dict(m=1, h=60, d=1440)[match[2]])
    return dict(estimate=eta.isoformat(), deadline=(eta + timedelta(hours=1)).isoformat())


def replace_files(doc, row, swaps):
    """Swap file evidence that no longer exists for a file that does; the history keeps the old path."""
    gone = gone_files(doc, row)
    for old, new in swaps:
        files = row['evidence'].get('file', [])
        if old not in files:
            raise ValueError(f"{old} is not a file entry of row {row['id']}; its entries: {', '.join(files) or 'none'}")
        if (Path(doc['workspace']) / old).exists():
            raise ValueError(f'{old} still exists; only an entry that is gone is replaced. Add another with --file')
        path = Path(doc['workspace']) / new
        if not (path.is_file() and path.stat().st_size):
            raise ValueError(f'{new} is not an existing nonempty file')
        row['evidence']['file'] = list(dict.fromkeys(new if value == old else value for value in files))
    named = dict(swaps)
    if set(gone) - set(named):  # one at a time, each would be refused for the others
        raise ValueError(f"Row {row['id']} has more gone files; replace them all in one command: "
                         + replace_command(row, [(old, named.get(old, 'NEW')) for old in gone]))


def commit_patch_id(repo, value):
    if not COMMIT_ID.fullmatch(value):
        raise ValueError(f'{value}: give a commit ID of 7 to 64 hex characters')
    try:
        def git(*args, **kwargs):
            return subprocess.run(['git', *args], cwd=repo, capture_output=True, check=True, **kwargs).stdout

        sha = git('rev-parse', '--verify', f'{value}^{{commit}}').decode().strip()
        header = git('cat-file', 'commit', sha).split(b'\n\n', 1)[0]
        parents = [line[7:].decode() for line in header.splitlines() if line.startswith(b'parent ')]
        if len(parents) > 1:
            raise ValueError(f'{value} is a merge commit; replace-commit requires a single patch')
        patch = git('diff-tree', '--root', '-r', '-p', '--no-commit-id', '--binary', '--no-color', '--no-renames',
                    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short',
                    *parents, sha, '--')
        patch_id = git('patch-id', '--stable', input=patch).split()
    except subprocess.CalledProcessError as error:
        detail = error.stderr.decode(errors='replace').strip()
        raise ValueError(f'Cannot compute patch-id for {value} in {repo}: {detail}') from error
    if not patch_id:
        raise ValueError(f'{value} has an empty patch-id')
    return sha, patch_id[0]


def replace_commits(doc, row, swaps):
    commits = row['evidence'].get('commit', [])
    repo, named, branches = commit_context(doc, row, require_integration=True)
    if not named:
        raise ValueError('No integration branch is configured for replace-commit')
    replacements = {}
    for old, new in swaps:
        if old not in commits:
            raise ValueError(f"{old} is not a commit entry of row {row['id']}; its entries: {', '.join(commits) or 'none'}")
        if old in replacements:
            raise ValueError(f'Give only one replacement for {old}')
        _, old_patch = commit_patch_id(repo, old)
        sha, new_patch = commit_patch_id(repo, new)
        if old_patch != new_patch:
            raise ValueError(f'{old} and {new} have different stable patch-ids')
        replacements[old] = sha
    for old, sha in replacements.items():
        if commit_reachable(repo, old, branches):
            raise ValueError(f'{old} still passes the commit evidence check')
        if not commit_reachable(repo, sha, ['refs/heads/' + named[0]]):
            raise ValueError(f'{sha} is not on `{named[0]}`, the integration branch in {repo}. '
                             f'Run `{replace_commit_command(row, old)}` with a commit on that branch')
    row['evidence']['commit'] = [replacements.get(value, value) for value in commits]
    return [dict(old=old, new=sha, introduced=sha not in commits) for old, sha in replacements.items()]


def late_fix_route(row):
    """A commit added to a closed impl row has no review and no way to get one, so it takes a new row."""
    base = (row['evidence'].get('commit') or [row.get('candidate')])[-1]
    command = ['ledger', 'add', '--stage', 'impl', '--ticket', str(row['ticket']), '--agent', str(row['agent']),
               '--evidence', 'commit']
    for flag, value in (('--base-commit', base), ('--branch', row.get('branch')), ('--worktree', row.get('worktree'))):
        if value:
            command += [flag, value]
    return (f"Row {row['id']} is an implementation row: a commit added after it closed has no final review, so the "
            f'merge check would refuse it for good. Open a row for the follow-up fix with `{shlex.join(command)}`, '
            'have it reviewed and QA\'d, and close it with that commit')


def record_session(row, by):
    """A name can go to another agent later; the session says who did this row."""
    from lat_scope import caller_session
    if sid := caller_session(row, by):
        row['session_id'] = sid


def transition(doc, args):
    if not 1 <= args.row <= len(doc['items']):
        raise ValueError('Choose an existing row')
    row = doc['items'][args.row - 1]
    action = args.action
    if action == 'amend':
        # More evidence for work that stays done: nothing that reads the row sees it reopened.
        added = {k: getattr(args, k) for k in KINDS if getattr(args, k)}
        swaps = args.replace_file
        commit_swaps = args.replace_commit
        if args.by not in (doc['orchestrator'], row['agent']):
            raise ValueError(f"Only the controller {doc['orchestrator']} or the row's agent {row['agent']} amends it")
        if 'commit' in added and row['stage'] == 'impl':
            raise ValueError(late_fix_route(row))
        if commit_swaps and row['stage'] == 'impl':
            raise ValueError('An implementation (impl) row cannot use --replace-commit')
        if commit_swaps and row['stage'] not in ('other', 'research') and args.by != row['agent']:
            raise ValueError(f"Only {row['agent']}, who did row {args.row}, can use --replace-commit on it")
        if 'commit' in added and args.by != row['agent']:
            # A commit on a row says its agent reviewed, built or tested that commit: only that agent can say so.
            raise ValueError(f"Only {row['agent']}, who did row {args.row}, can add a commit to it: ask it to run "
                             f'ledger amend {args.row} --commit SHA --reason WHY. You can add --file and --gate')
        if row['status'] != 'done' or not (added or swaps or commit_swaps) or not args.reason.strip():
            raise ValueError('Give a done row, a nonempty --reason and the evidence to add (--file, --commit or '
                             '--gate) or evidence to replace (--replace-file OLD NEW or --replace-commit OLD NEW)')
        if swaps:
            replace_files(doc, row, swaps)
        repairs = replace_commits(doc, row, commit_swaps) if commit_swaps else []
        if added.get('commit') and not row['evidence'].get('commit') and row.get('candidate'):
            row['covers_candidate'] = True  # the merge check still counts the commit it closed on
        for kind, values in added.items():
            row['evidence'][kind] = row['evidence'].get(kind, []) + values
        verify(doc, row)
        keep_one_of_each(row)
        row['history'].append(dict(at=now(), action='amend', by=args.by, reason=args.reason.strip(), added=added,
                                   **(dict(replaced=swaps) if swaps else {}),
                                   **(dict(replaced_commits=repairs) if repairs else {})))
        return
    if row['status'] == 'blocked' and action == 'cancel' and withdrawn(doc, row):
        # Cancelling drops this row's work and never answers the question. Rows this row's own
        # question blocked stop waiting; a block from another row stays on that row.
        # The cancelled row resumes nothing, so neither it nor its files count in overlap checks.
        own = row['blocks'].pop(str(row['id']), None)
        row['blocks'].clear()
        if own:
            release(doc, str(row['id']))
        row.update(status=row['blocked_from'], blocked_from=None, blocked_reason=None)
    if action == 'qa-waive':
        qa_waive(doc, row, args.decision)
        row['history'].append(dict(at=now(), action=action, by=args.by))
        return
    if row['status'] in ('done', 'cancelled') or row['status'] == 'blocked' and action != 'unblock':
        raise ValueError(f"Row {args.row} is {row['status']} {row['blocked_reason'] or ''}")
    if action == 'estimate':
        if row['status'] != 'in_progress':
            raise ValueError('Start this row first')
        if row['agent'] != args.by:
            raise ValueError(f"Assigned to {row['agent']}")
        if not args.eta or not args.reason.strip():
            raise ValueError('Give --eta +30m, +2h or +1d and a nonempty --reason')
        row.setdefault('estimates', []).append(dict(at=now(), was=row['estimate'], reason=args.reason.strip()))
        row.update(eta_fields(args.eta))
    elif action == 'start':
        if row['status'] == 'in_progress':
            raise ValueError(f'Already started. To move the estimate: ledger estimate {args.row} '
                             '--eta +30m --reason TEXT')
        if any(doc['items'][i - 1]['status'] != 'done' for i in row['depends_on']):
            raise ValueError('Finish dependencies first')
        check_overlap(doc, row)
        if row['agent'] and row['agent'] != args.by:
            raise ValueError(f"Assigned to {row['agent']}")
        if row['stage'] == 'qa':
            row['candidate'] = candidate(doc, row)
        row.update(status='in_progress', agent=args.by, started_at=now())
        record_session(row, args.by)
        if args.eta:
            row.update(eta_fields(args.eta))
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
            raise ValueError(f"Assigned to {row['agent']}. The controller can hand it over: "
                             f'ledger reassign {args.row} --to {args.by} --reason TEXT')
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
        if row['stage'] == 'qa' and not args.commit and (head := candidate(doc, row)) != row.get('candidate'):
            first = str(row.get('candidate'))
            raise ValueError(f'The checkout was at {first[:12]} when this row started and is at {str(head)[:12]} '
                             f'now. Say which commit you tested: ledger done {args.row} --commit {first} (you '
                             f'tested the earlier one and only added evidence since) or --commit {head} (you '
                             'switched to the candidate after starting), with the same evidence')
        if row['stage'] == 'qa':
            if not args.qa_counts or min(args.qa_counts) < 0 or not sum(args.qa_counts):
                raise ValueError('Give the QA result counts (count NOT_EXECUTED as unproven): '
                                 f"ledger done {row['id']} --qa-counts <PASS> <FAIL> <UNPROVEN>")
            row['qa_counts'] = dict(zip(('pass', 'fail', 'unproven'), args.qa_counts))
        row.update(evidence={k: getattr(args, k) for k in KINDS if getattr(args, k)})
        verify(doc, row)
        keep_one_of_each(row)
        split_report(row)
        row.update(status='done', done_at=now())
        record_session(row, args.by)
    else:
        review(doc, row, args)
    row['history'].append(dict(at=now(), action=action, by=args.by))


def reassign(doc, args):
    """The controller hands an open row to another agent, for example when its agent ran out of quota."""
    if not 1 <= args.row <= len(doc['items']):
        raise ValueError('Choose an existing row')
    row = doc['items'][args.row - 1]
    if args.by != doc['orchestrator']:
        raise ValueError(f"Only the controller {doc['orchestrator']} reassigns rows; report to it instead")
    if row['status'] not in ('assigned', 'unassigned', 'in_progress'):
        raise ValueError(f"Row {args.row} is {row['status']}; only an open row moves")
    if not args.to.strip() or args.to == row['agent'] or not args.reason.strip():
        raise ValueError('Give another agent with --to and a nonempty --reason')
    row['history'].append(dict(at=now(), action='reassign', by=args.by, was=row['agent'], to=args.to,
                               was_session=row.pop('session_id', None),
                               reason=args.reason.strip()))
    row.update(agent=args.to, status='assigned' if row['status'] == 'unassigned' else row['status'])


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
        if args.action == 'downgrade':
            return _journal.downgrade(path, tip)
        if args.action == 'add':
            add(doc, args)
        elif args.action == 'leave-tiny':
            leave_tiny(doc, args.row, args.reason, args.by)
        elif args.action == 'reassign':
            reassign(doc, args)
        elif args.action == 'align-branch':
            align_branch(doc, args.reason, args.by)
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
    actions.add_parser('downgrade', help='Rewrite the history for LAT tools that only read whole-document '
                                         'lines. The next write by this version converts it again')
    confirm = actions.add_parser('confirm', help='Reconfirm the displayed surviving state of a row')
    confirm.add_argument('row', type=int)
    confirm.add_argument('--reason', required=True)
    for kind in KINDS:
        confirm.add_argument('--' + kind, action='append', help='Replace missing evidence')
    for name in ('start', 'done', 'block', 'unblock', 'cancel', 'estimate'):
        action = actions.add_parser(name)
        action.add_argument('row', type=int)
        if name in ('block', 'cancel', 'estimate'):
            action.add_argument('--reason', required=True)
        if name in ('start', 'estimate'):
            action.add_argument('--eta')
        if name == 'done':
            for kind in KINDS:
                action.add_argument('--' + kind, action='append')
            action.add_argument('--qa-counts', nargs=3, type=int, metavar=('PASS', 'FAIL', 'UNPROVEN'))
    leave = actions.add_parser('leave-tiny', help="Move a tiny row's whole ticket to the normal flow")
    leave.add_argument('row', type=int)
    leave.add_argument('--reason', required=True)
    align = actions.add_parser('align-branch', help='Stop naming an integration branch in this ledger, so it '
                                                    'inherits the one .suite-gate.json sets')
    align.add_argument('--reason', required=True)
    move = actions.add_parser('reassign', help='Controller hands an open row to another agent')
    move.add_argument('row', type=int)
    move.add_argument('--to', required=True)
    move.add_argument('--reason', required=True)
    waive = actions.add_parser('qa-waive', help="Record the user's decision to go on with a QA row's FAIL or UNPROVEN")
    waive.add_argument('row', type=int)
    waive.add_argument('--decision', required=True, metavar="'ID rN'")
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
            action.add_argument('--commit', help='The reviewed commit, when the branch moved since')
    more = actions.add_parser('amend', help='Add evidence to a done row, which stays done')
    more.add_argument('row', type=int)
    more.add_argument('--reason', required=True)
    for kind in KINDS:
        more.add_argument('--' + kind, action='append')
    more.add_argument('--replace-file', nargs=2, action='append', default=[], metavar=('OLD', 'NEW'),
                      help='Replace a file evidence entry that no longer exists')
    more.add_argument('--replace-commit', nargs=2, action='append', default=[], metavar=('OLD', 'NEW'),
                      help='Replace stale commit evidence with the same patch on the integration branch (repeatable)')
    for action in actions.choices.values():
        action.add_argument('--by', default=os.environ.get('HCOM_INSTANCE_NAME'))
        action.add_argument('--ledger', type=Path)
        action.add_argument('--client', choices=CLIENTS, default='codex')
