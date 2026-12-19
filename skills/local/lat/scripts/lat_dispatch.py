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


def before_spawn(name):
    """Standalone hcom-spawn also serves clients that have never used LAT."""
    for client, key in session.CLIENTS.items():
        sid = os.environ.get(key)
        if sid and (path := session.session_path(client, sid)).is_file():
            record = json.loads(path.read_text())
            if record.get('agent') in (name, os.environ.get('HCOM_INSTANCE_NAME')):
                controller(client)
                return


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
        if record['status'] != 'active':
            raise ValueError('Use legacy lat-dispatch.py and hcom-spawn-legacy for this legacy session.')
    if Path(record['ledger']).with_suffix('.rollback').exists():
        raise ValueError('Dispatch stopped for rollback. Finish the handover first.')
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
    route = json.loads(result.stdout)
    sys.path.insert(0, str(SPAWN.parent))
    from routing import client
    return flags, route, client(route[0][0], args.vendor)


def brief(row, record):
    cli = shlex.join(['uv', 'run', '--no-project', 'python', str(HERE / 'lat.py')])
    workspace = shlex.quote(record['workspace'])
    owner = record['agent']
    target = shlex.quote(record['ledger'])
    report = shlex.quote(row['brief'] + '.report.md')
    fields = '\n'.join(f"- {key}: {row[key.replace('-', '_')] or 'none'}" for key in ledger.CARD)
    text = f"""# {row['ticket']} / {row['stage']} / row {row['id']}
{row['goal']}

Skills to load: {', '.join(row['skills'])}
{fields}
- Expected files: {', '.join(row['files']) or 'none'}
- Required evidence: {', '.join(row['evidence_kinds'])}

Start before work. Work in the listed worktree. Check preflight and stop and report unmet conditions or exhausted live actions.
{cli} ledger start {row['id']} --ledger {target} --by "$HCOM_INSTANCE_NAME" --eta +30m
Use your own estimate. Record evidence with ledger done on this same row and ledger.
Use secrets only through pd run or uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py.
Never read secret files or print secret values.
Use English for all agent communication. Report blockers and results to @{owner}, no start acknowledgement.
After three failed fix-and-verify rounds on one target report evidence and the next hypothesis immediately.
Write your full report to {report} before sending a summary and path:
hcom send @{owner} --intent inform --name "$HCOM_INSTANCE_NAME" -- 'Summary and report path'
When waiting, replace TARGET and the reason or set an alarm in minutes:
{cli} watch wait --workspace {workspace} --agent "$HCOM_INSTANCE_NAME" --for TARGET --reason 'Waiting for reply'
{cli} watch alarm --workspace {workspace} --agent "$HCOM_INSTANCE_NAME" --after 30 --reason 'Resume work'
"""
    if row['stage'] in ('qa', 'qa-draft'):
        text += 'Unless the ticket requires it, do not change product state files to simulate scenarios.\n'
    if row['stage'] in ('review', 'spec-review') and row['client'] == 'claude':
        text += ('Severity calibration: 甲 breaks ordinary use, 乙 loses or leaks data, '
                 '丙 requires rare timing or deliberate action. For 甲/乙 give the ordinary action, '
                 'file:line and wrong result. Without that trigger grade it 丙.\n')
    return text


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


def isolate(row):
    root = Path(tempfile.gettempdir()).resolve()
    if '.lat' in root.parts:
        root = Path('/tmp')
    home = Path(tempfile.mkdtemp(dir=root, prefix=row['tag'] + '-'))
    if row['client'] == 'claude':
        session.write(home / 'settings.json', {'promptSuggestionEnabled': False})
    row['client_home'] = str(home)
    row['temp_paths'] = f"{row['temp_paths'] or ''} {home} (secret: shred -u)".strip()
    key = 'CLAUDE_CONFIG_DIR' if row['client'] == 'claude' else 'CODEX_HOME'
    return f'{key}={shlex.quote(str(home))} '


def dispatch(args):
    if args.tag is not None and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', args.tag):
        raise ValueError('Use letters, numbers, underscores and hyphens for --tag')
    flags, route, client = plan(args)
    args.model, effort = route[0]
    record = controller(args.client)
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
        args.tag = args.tag or f"{record['agent']}-r{record['round']}-{doc['next_id']}"
        ledger.add(doc, args, split_at=SPLIT_AT if args.stage == 'impl' else None)
        row = doc['items'][-1]
        if row['status'] == 'blocked' or any(doc['items'][i - 1]['status'] != 'done' for i in args.depends):
            raise ValueError('Finish dependencies before dispatch')
        ledger.check_overlap(doc, row, dispatch=True)
        runs.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile('w', dir=runs, prefix=f"row-{row['id']}-",
                                         suffix='.brief.md', delete=False) as output:
            row.update(brief=output.name, skills=args.skills, goal=args.goal, route=route,
                       client=client, effort=effort)
            prefix = isolate(row) if args.isolate_home else ''
            output.write(brief(row, record))
        doc['updated_at'] = ledger.now()
        _journal.append(path, tip, doc, 'dispatch')
    prompt = f"Your task from {record['agent']} is in {row['brief']}. Read that file and follow it."
    print('--hcom-prompt', shlex.quote(prompt), flush=True)
    print('cd ' + shlex.quote(args.worktree) + ' && ' + prefix + shlex.join(['uv', 'run', '--no-project', 'python', str(SPAWN), 'spawn',
                               *flags, '--name', record['agent'], '--tag', args.tag, '--brief', row['brief']]))


def register(groups):
    p = groups.add_parser('dispatch', help=__doc__, description=__doc__)
    p.set_defaults(func=dispatch, agent=None)
    p.add_argument('--client', choices=session.CLIENTS, default='codex', help='Controller client')
    p.add_argument('--ticket', required=True)
    p.add_argument('--stage', required=True, choices=ledger.STAGES)
    p.add_argument('--goal', required=True, help='Task, scope, collaborators and acceptance criteria')
    p.add_argument('--skills', required=True, nargs='+')
    p.add_argument('--task', help='hcom-spawn route (defaults from stage)')
    p.add_argument('--isolate-home', action='store_true', help='Create a clean client home for testing')
    p.add_argument('--depends', type=int, nargs='+', default=[])
    p.add_argument('--files', nargs='+', default=[])
    p.add_argument('--tiny', action='store_true')
    p.add_argument('--evidence', nargs='+', choices=ledger.KINDS, default=['file'])
    for key in dict.fromkeys(ledger.CARD + OPTIONS):
        p.add_argument('--' + key)
