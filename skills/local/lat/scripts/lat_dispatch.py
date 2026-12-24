"""Create a ledger row and worker brief, then print the hcom-spawn launch command."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

import _journal
import lat_ledger as ledger
import lat_session as session

HERE = Path(__file__).resolve().parent
SPAWN = HERE.parents[1] / 'hcom-spawn/scripts/spawn.py'
OPTIONS = ('vendor', 'model', 'skill-model', 'effort', 'cap', 'qa', 'complex-reason')
SPLIT_AT = 6  # normal tickets carry 4-5 acceptance items; #903 had 8 and #908 had 11
SHARED = ('Scope: deliver what the ticket asks for and what it cannot work without. Report any other risk you notice '
          'in one line instead of building for it. Check each criterion once, at the cheapest level that would catch it '
          'failing. Exception: when the work touches security, data deletion or login, test it thoroughly, variant forms '
          'included.\n')
REVIEW_GRADES = ('Grades: 甲 breaks ordinary use, 乙 loses or leaks data, 丙 is everything else. For each 甲 or 乙 state '
                 'how ordinary use reaches it, the file:line and the wrong result; without that it is 丙, one line. In '
                 'security, data deletion and login work, a variant form someone could plausibly write counts as '
                 'ordinary use.\n')


def before_spawn(name):
    """Standalone hcom-spawn also serves clients that have never used LAT."""
    for client, key in session.CLIENTS.items():
        sid = os.environ.get(key)
        if sid and (path := session.session_path(client, sid)).is_file():
            record = json.loads(path.read_text())
            names = {name, os.environ.get('HCOM_INSTANCE_NAME')}
            if record.get('agent') in names or names & current_names(record):
                controller(client)
                return


def current_names(record):
    """What HCOM calls this controller now; empty when HCOM cannot say."""
    import lat_watch
    try:
        agents = lat_watch.roster()
        return lat_watch.aliases(agents, lat_watch.address(record['client'], record['session_id'],
                                                           record['agent'], agents))
    except (OSError, ValueError, KeyError):
        return set()


def controller(client):
    sid = os.environ.get(session.CLIENTS[client])
    path = session.session_path(client, sid)
    if not path.exists():
        raise ValueError(f'Run session activate --client {client} --workspace PATH first')
    record = json.loads(path.read_text())
    if (record.get('version'), record.get('client'), record.get('session_id')) != (2, client, sid):
        raise ValueError('Check the LAT2 session record before dispatch')
    if record['status'] == 'inactive':
        prior = ledger.read(Path(record['ledger']))
        session.session(argparse.Namespace(action='activate', workspace=Path(record['workspace']),
                                           client=client, integration_branch=prior.get('integration_branch')))
        record = json.loads(path.read_text())
    print('Ledger:', record['ledger'], flush=True)
    if (HERE / 'lat_watch.py').is_file():
        import lat_watch
        lat_watch.ensure_running(record)
    else:
        print('Install the LAT2 watch module to enable stall monitoring.', file=sys.stderr)
    return record


def plan(args):
    task = args.task or {'qa': 'qa', 'qa-draft': 'qa', 'review': 'review',
                         'spec-review': 'review', 'impl': 'backend'}.get(args.stage)
    if not task:
        raise ValueError('Specify --task from hcom-spawn spawn.py plan --help')
    flags = [task]
    for key in OPTIONS:
        if value := getattr(args, key.replace('-', '_')):
            flags.extend(['--' + key, value])
    result = subprocess.run([sys.executable, SPAWN, 'plan', *flags], text=True, capture_output=True)
    if result.returncode:
        raise ValueError(result.stderr.strip())
    print(result.stderr, end='', file=sys.stderr)  # what is wrong with the host's model settings
    route = json.loads(result.stdout)
    sys.path.insert(0, str(SPAWN.parent))
    from routing import client
    return flags, route, client(route[0][0], args.vendor)


CHECKBOX = re.compile(r'^[ \t]*- \[[ xX]\][ \t]+(\S.*?)[ \t]*$', re.M)
ACCEPTANCE = re.compile(r'^#+[^\n]*(?:驗收|完成條件|[Aa]cceptance)[^\n]*\n(.*?)(?=^#+ |\Z)', re.M | re.S)


def criteria(body):
    """The ticket's acceptance checkboxes, word for word: those under an acceptance heading when
    the ticket has one (to-do lists use checkboxes too), else every checkbox (retro B01, B03)."""
    parts = ACCEPTANCE.findall(body or '')
    return CHECKBOX.findall('\n'.join(parts) if parts else body or '')


def brief(row, record):
    cli = shlex.join(['uv', 'run', '--no-project', 'python', str(HERE / 'lat.py')])
    workspace = shlex.quote(record['workspace'])
    target = shlex.quote(record['ledger'])
    report = shlex.quote(row['brief'] + '.report.md')
    fields = '\n'.join(f"- {key}: {row[key.replace('-', '_')] or 'none'}" for key in ledger.CARD
                       if key != 'tag')  # starts with the controller's name, which can change
    headings = ledger.REPORT_HEADINGS if row['stage'] in ledger.SPLIT_REPORT_STAGES else ''
    text = f"""# {row['ticket']} / {row['stage']} / row {row['id']}
{row['goal']}

Skills to load: {', '.join(row['skills'])}
{fields}
- Expected files: {', '.join(row['files']) or 'none'}
- Required evidence: {', '.join(row['evidence_kinds'])}

Start before work. Work in the listed worktree. Run the preflight check before the first live action and put its result in the report; a failed setup attempt counts as a live action. Stop and report unmet conditions or exhausted live actions.
{cli} ledger start {row['id']} --ledger {target} --by "$HCOM_INSTANCE_NAME" --eta +30m
Use your own estimate. Record evidence with ledger done on this same row and ledger.
Use secrets only through pd run or uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py.
Never read secret files or print secret values.
Use English for all agent communication. Report blockers, questions and results to the controller only with the report command below, no start acknowledgement. It finds the controller's current HCOM name, which can differ from the one in your launch prompt, and prints it. If it exits non-zero the message was not delivered: follow the reason it prints.
After three failed fix-and-verify rounds on one target report evidence and the next hypothesis immediately.
Write your full report to {report} before sending a summary and path{headings} (--intent request when you need an answer):
{cli} report --client {record['client']} --ledger {target} --intent inform --name "$HCOM_INSTANCE_NAME" -- 'Summary and report path'
When waiting, replace TARGET and the reason or set an alarm in minutes:
{cli} watch wait --workspace {workspace} --agent "$HCOM_INSTANCE_NAME" --for TARGET --reason 'Waiting for reply'
{cli} watch alarm --workspace {workspace} --agent "$HCOM_INSTANCE_NAME" --after 30 --reason 'Resume work'
"""
    if row.get('client_home'):
        key = 'CLAUDE_CONFIG_DIR' if row['client'] == 'claude' else 'CODEX_HOME'
        text += (f"Clean client home for the test clients you start: {key}={shlex.quote(row['client_home'])}. "
                 'Set it on their command only. Your own session keeps its login.\n')
    if row.get('criteria'):
        text += ('\nAcceptance criteria, copied from the ticket when this row was dispatched. The ticket '
                 'decides: anything above that asks for more or less is an observation to report, not a '
                 'pass or fail.\n' + ''.join(f'{n}. {item}\n' for n, item in enumerate(row['criteria'], 1)))
    if row['stage'] == 'qa':
        text += ('Finish with the counts of your result list; NOT_EXECUTED counts as unproven:\n'
                 f"{cli} ledger done {row['id']} --ledger {target} --by \"$HCOM_INSTANCE_NAME\" "
                 '--qa-counts <PASS> <FAIL> <UNPROVEN> --file <result list>\n')
    if row['stage'] in ('qa', 'qa-draft'):
        text += 'Unless the ticket requires it, do not change product state files to simulate scenarios.\n'
    if row['stage'] in ('impl', 'review', 'qa', 'qa-draft'):
        text += SHARED
    if row['stage'] == 'review':
        text += REVIEW_GRADES
    if row['stage'] == 'spec-review' and row['client'] == 'claude':
        text += ('Severity calibration: 甲 breaks ordinary use, 乙 loses or leaks data, '
                 '丙 requires rare timing or deliberate action. For 甲/乙 give the ordinary action, '
                 'file:line and wrong result. Without that trigger grade it 丙.\n')
    if confirms := row.get('tiny_impl') or row['tiny'] and row['stage'] == 'impl' and row['id']:
        text += (f'Tiny lane: the merge of {row["ticket"]} is refused until an independent reviewer has '
                 'looked at the final commit and confirmed the four limits (one ticket, a few added code '
                 'lines, no new feature, no data or storage format change) with exactly:\n'
                 f'{cli} ledger review-result --row {confirms} --ledger {target} '
                 '--reviewer "$HCOM_INSTANCE_NAME" --clean --tiny-confirm\n'
                 'If that command lists hints, repeat it with --tiny-hints \'how each was checked\'. '
                 f'A change outside the limits: report it; the controller runs ledger leave-tiny {confirms} --ledger {target} --reason WHY.\n')
    return text


def owner_of(client, path):
    """The session record of the controller that runs this ledger now: its own, or its successor's."""
    sid, seen = path.stem.rsplit('-r', 1)[0], set()
    while True:
        try:
            record = json.loads(session.session_path(client, sid).read_text())
        except FileNotFoundError:
            record = {}
        if (record.get('version'), record.get('client'), record.get('session_id')) != (2, client, sid):
            raise ValueError(f'no LAT session record for {client} {sid}')
        seen.add((client, sid))
        after = record.get('successor_client'), record.get('successor_session')
        if record.get('status') != 'inactive' or not all(after) or after in seen:
            return record
        client, sid = after


def report(args):
    """Send to the controller under the name HCOM has for its session at this moment."""
    text = ' '.join(args.text).strip()
    if not text:
        raise ValueError("Give the message: report ... -- 'Summary and report path'")
    try:
        import lat_watch
        record = owner_of(args.client, args.ledger)
        name = lat_watch.reachable(record['client'], record['session_id'], record['agent'])
        # hcom-spawn is installed apart from this skill: its sender retries a locked database.
        sender = SPAWN.with_name('send.py')
        send = [sys.executable, str(sender)] if sender.is_file() else ['hcom', 'send']
        result = subprocess.run([*send, '@' + name, '--intent', args.intent, '--name', args.name, '--', text],
                                stdin=subprocess.DEVNULL, text=True, capture_output=True)
        if result.returncode:
            raise ValueError(result.stderr.strip() or result.stdout.strip() or f'hcom exited {result.returncode}')
    except (OSError, ValueError) as error:
        raise ValueError(f'NOT delivered to the controller: {error}') from error
    print(result.stdout, end='')
    print(f'Sent to the controller, now @{name}')


def suggest(worktree, base):
    """Count added and removed code lines, including the destination of a rename."""
    diff = subprocess.run(['git', 'diff', '--numstat', '-z', '-M', '--end-of-options',
                           f'{base}...HEAD', '--'], cwd=worktree, capture_output=True)
    if diff.returncode:
        raise ValueError('Check --base-commit and --worktree: ' + os.fsdecode(diff.stderr))
    fields = iter(os.fsdecode(diff.stdout).split('\0'))
    lines = 0
    for item in fields:
        if not item:
            continue
        added, deleted, name = item.split('\t', 2)
        if not name:
            next(fields)
            name = next(fields)
        p = Path(name)
        if ({'docs', 'test', 'tests', '__tests__', 'e2e', 'qa_e2e'}.intersection(p.parts[:-1])
                or p.name.startswith('test_') or p.stem.endswith('_test')
                or '.test.' in p.name or '.spec.' in p.name
                or p.suffix.lower() in {'.md', '.mdx', '.rst', '.txt'}):
            continue
        lines += sum(int(n) for n in (added, deleted) if n != '-')
    who = '1 (Standards)' if lines <= 60 else '2 (Standards + Spec)'
    print(f'Recommended reviewers: {who}, {lines} changed code lines')


# Files whose change the user sees. A row that lists one needs visual acceptance (retro #257: the
# card said none, a clipped panel passed review and the controller found it by chance).
UI_FILE = re.compile(r'\.(?:svelte|vue|tsx|jsx|css|scss|html)$|(?:^|/)res/(?:layout|drawable)[^/]*/', re.I)


def visual_gap(args):
    seen = [name for name in args.files if UI_FILE.search(name)]
    if (seen and args.stage in ('impl', 'qa')
            and (args.visual_acceptance or 'none').strip().lower() in ('none', '無')):
        raise ValueError(
            f"{', '.join(seen[:3])} is something the user sees. Add --visual-acceptance "
            "'<what to look at>; <what to compare against>; <what counts as wrong>' "
            "(references/visual-acceptance.md), or --visual-acceptance 'unchanged: <why nothing visible changes>'")


def isolate(row):
    root = Path(tempfile.gettempdir()).resolve()
    if '.lat' in root.parts:
        root = Path('/tmp')
    home = Path(tempfile.mkdtemp(dir=root, prefix=row['tag'] + '-'))
    if row['client'] == 'claude':
        session.write(home / 'settings.json', {'promptSuggestionEnabled': False})
    row['client_home'] = str(home)
    row['temp_paths'] = f"{row['temp_paths'] or ''} {home} (secret: shred -u)".strip()


def port_problem(text):
    """Why a port named in --owned-resources cannot be relied on, or None; a port already in use
    only warns, since a QA row may reuse the stack its implementer left running. Only numbers
    written after the word port count (`ports 18100-18109`, `port 7120`)."""
    try:
        low, high = map(int, Path('/proc/sys/net/ipv4/ip_local_port_range').read_text().split())
        taken = set()
        for table in ('tcp', 'tcp6'):
            for line in Path('/proc/net', table).read_text().splitlines()[1:]:
                fields = line.split()
                if fields[3] == '0A':  # listening
                    taken.add(int(fields[1].rsplit(':', 1)[1], 16))
    except (OSError, ValueError, IndexError):
        return None  # not Linux, or unreadable: nothing to compare with
    hint = f"choose ports below {low} that `ss -ltn` does not list, e.g. --owned-resources 'ports 18100-18109'"
    for first, last in re.findall(r'\bports?\b[\s:=]*(\d{2,5})(?:\s*[-–]\s*(\d{2,5}))?', text or '', re.I):
        start, end = int(first), int(last or first)
        name = first if end == start else f'{start}-{end}'
        if end < start or end > 65535:
            return f'Port range {name} is not a range; {hint}'
        if start <= high and end >= low:
            return (f'Port {name} lies in {low}-{high}, which the system hands to any program that asks, '
                    f'so it can be taken mid-test; {hint}')
        if used := sorted(taken.intersection(range(start, end + 1))):
            print(f"Warning: port {', '.join(map(str, used))} in {name} is already listening on this host. "
                  'Unless that is the stack this row reuses, cancel the row and dispatch again with free ports.',
                  file=sys.stderr)


def dispatch(args):
    if args.tag is not None and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', args.tag):
        raise ValueError('Use letters, numbers, underscores and hyphens for --tag')
    if args.stage == 'impl' and args.branch and not args.worktree:
        raise ValueError(f'An impl row on branch {args.branch} needs its own checkout; without --worktree the '
                         'worker switches the main checkout every controller shares. Run '
                         f'`git worktree add PATH {args.branch}` (add -b for a new branch) and pass --worktree PATH, '
                         'or pass the main checkout itself as --worktree if nobody else uses it')
    if problem := port_problem(args.owned_resources):
        raise ValueError(problem)
    visual_gap(args)
    flags, route, client = plan(args)
    args.model, effort = route[0]
    record = controller(args.client)
    import lat_watch
    agents = lat_watch.roster()
    own = lat_watch.address(record['client'], record['session_id'], record['agent'], agents)
    own = agents[own].get('base_name') or own  # the form HCOM_INSTANCE_NAME has
    path = Path(record['ledger'])
    workspace = Path(record['workspace'])
    args.worktree = str(Path(args.worktree or workspace).resolve(strict=True))
    if args.stage == 'review' and args.base_commit:
        suggest(args.worktree, args.base_commit)
    elif args.stage == 'review':
        print('Supply --base-commit for a reviewer recommendation.')
    number = ledger.ticket_ref(workspace, args.ticket)[1]
    runs = Path(args.runs or workspace / '.lat/runs' / f'issue-{number}').resolve()
    args.runs = str(runs)
    with _journal.locked(path):
        tip, doc, pending = ledger.load(path)
        if pending:
            raise ValueError('Unverified ledger. Use ledger show and confirm each row.')
        args.tag = args.tag or f"{own}-r{record['round']}-{doc['next_id']}"
        ticket = ledger.add(doc, args, split_at=SPLIT_AT if args.stage == 'impl' else None, announce=False)
        row = doc['items'][-1]
        if row['status'] == 'blocked' or any(doc['items'][i - 1]['status'] != 'done' for i in args.depends):
            raise ValueError('Finish dependencies before dispatch')
        ledger.check_overlap(doc, row, dispatch=True)
        print(row['id'])  # only now: a refused dispatch must not end on a row number
        runs.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile('w', dir=runs, prefix=f"row-{row['id']}-",
                                         suffix='.brief.md', delete=False) as output:
            row.update(brief=output.name, skills=args.skills, goal=args.goal, route=route,
                       client=client, effort=effort)
            if args.isolate_home:
                isolate(row)
            output.write(brief(dict(row, criteria=criteria(ticket['body']) if ticket else []), record))
        # The launch uses this, so settings changed in between do not touch a row already dispatched.
        Path(row['brief'] + '.route.json').write_text(json.dumps(route) + '\n')
        doc['updated_at'] = ledger.now()
        _journal.append(path, tip, doc, 'dispatch')
    prompt = f"Your task is in {row['brief']}. Read that file and follow it."
    print('--hcom-prompt', shlex.quote(prompt), flush=True)
    print('cd ' + shlex.quote(args.worktree) + ' && ' + shlex.join(['uv', 'run', '--no-project', 'python', str(SPAWN), 'spawn',
                               *flags, '--name', own, '--tag', args.tag, '--brief', row['brief'],
                               # an hcom-spawn from before the settings file has no such option
                               *(['--recorded'] if SPAWN.with_name('model_config.py').is_file() else [])]))


def register(groups):
    p = groups.add_parser('report', help='Send a message to the controller of a ledger, whatever its HCOM name is now',
                          description=report.__doc__)
    p.set_defaults(func=report)
    p.add_argument('--client', choices=session.CLIENTS, required=True, help='Controller client')
    p.add_argument('--ledger', type=Path, required=True)
    p.add_argument('--intent', choices=('inform', 'request'), default='inform')
    p.add_argument('--name', default=os.environ.get('HCOM_INSTANCE_NAME'),
                   required='HCOM_INSTANCE_NAME' not in os.environ, help='Your HCOM name')
    p.add_argument('text', nargs='*', help='The message, after --')
    p = groups.add_parser('dispatch', help=__doc__, description=__doc__)
    p.set_defaults(func=dispatch, agent=None)
    p.add_argument('--client', choices=session.CLIENTS, default='codex', help='Controller client')
    p.add_argument('--ticket', required=True)
    p.add_argument('--stage', required=True, choices=ledger.STAGES)
    p.add_argument('--goal', required=True, help='Task, scope, collaborators and acceptance criteria')
    p.add_argument('--skills', required=True, nargs='+')
    p.add_argument('--task', help='hcom-spawn route (defaults from stage)')
    p.add_argument('--isolate-home', action='store_true',
                   help='Create a clean client home and name it in the brief for the test clients '
                        'the worker starts; the worker itself stays logged in')
    p.add_argument('--depends', type=int, nargs='+', default=[])
    p.add_argument('--files', nargs='+', default=[])
    p.add_argument('--tiny', action='store_true')
    p.add_argument('--evidence', nargs='+', choices=ledger.KINDS, default=['file'])
    for key in dict.fromkeys(ledger.CARD + OPTIONS):
        p.add_argument('--' + key)
