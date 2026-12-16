"""Freeze this round, activate a fresh legacy successor, then transfer open work."""
import json
from pathlib import Path
import re
import subprocess
import sys

import _journal
import lat_ask as ask
import lat_handover as handover
import lat_ledger as ledger
import lat_watch as watch
from lat_session import CLIENTS, LEGACY, session_path, write


def activate_legacy(client, workspace, agent):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', agent):
        raise ValueError('Provide the controller HCOM name')
    root = ask.shared(workspace)
    for name in ('progress', 'tasks', 'decisions'):
        (root / name).mkdir(parents=True, exist_ok=True)
    progress = root / 'progress' / f'{agent}.md'
    progress.touch(exist_ok=True)
    result = subprocess.run([sys.executable, LEGACY, 'activate', '--client', client,
                             '--workspace', workspace, '--hcom-name', agent, '--progress', progress,
                             '--decisions', root / 'decisions', '--tasks', root / 'tasks'])
    if result.returncode:
        raise ValueError('Fix legacy activation before continuing rollback.')


def successor(agent, record):
    sid, client = agent.get('session_id'), agent.get('tool')
    if client not in CLIENTS or sid == record['session_id'] or agent.get('status') == 'inactive':
        raise ValueError('Choose another live legacy controller.')
    state = session_path(client, sid)
    root = ask.shared(Path(record['workspace']))
    path = root / 'sessions' / f'{sid}.json'
    old = json.loads(path.read_text()) if path.is_file() else {}
    if (any(old.get(k) != v for k, v in dict(client=client, session_id=sid, hcom_name=agent['name'],
            workspace=record['workspace'], status='active', decisions_path=str(root / 'decisions')).items())
            or (state.exists() and json.loads(state.read_text())['status'] == 'active')):
        raise ValueError('Activate the legacy successor in this workspace first.')
    return old


def rollback(args):
    if args.legacy_default:
        if not LEGACY.is_file():
            raise ValueError(f'Install legacy LAT at {LEGACY} first')
        write(session_path(args.client, 'router').parents[1] / 'legacy-only', True)
        return
    if args.restore:
        (session_path(args.client, 'router').parents[1] / 'legacy-only').unlink(missing_ok=True)
        return
    path, record = handover.controller(args.client)
    source = Path(record['ledger'])
    marker = source.with_suffix('.rollback')
    with ask.locked(marker):
        path, record = handover.controller(args.client)
        if record['ledger'] != str(source):
            raise ValueError('Controller round changed. Restart rollback.')
        if args.prepare:
            if not LEGACY.is_file():
                raise ValueError(f'Install legacy LAT at {LEGACY} first')
            with _journal.locked(source):
                ledger.verified(source)
                write(path.parents[1] / 'legacy-only', True)
                if not marker.exists():
                    write(marker, {})
            print('Dispatch frozen. Activate a fresh legacy controller, then run rollback --successor NAME.')
            return
        if not marker.exists():
            raise ValueError('Run rollback --prepare first.')
        agents = watch.roster(record['agent'])
        target = agents.get(args.successor)
        if not target or target['name'] == record['agent']:
            raise ValueError('Choose another controller by full HCOM name.')
        old = successor(target, record)
        count = transfer(ledger.read(source), old, agents, marker)
        handover.close_grant(record)
        current = watch.roster(record['agent']).get(args.successor, {})
        if successor(current, record)['ledger_path'] != old['ledger_path']:
            raise ValueError('Legacy round changed. Check the successor before retiring.')
        handover.retire(path, record, target['name'], old['session_id'], count)


def legacy(tool, *args):
    result = subprocess.run([sys.executable, LEGACY.with_name(f'lat-{tool}.py'), *args],
                            text=True, capture_output=True)
    if result.returncode:
        raise ValueError(result.stderr.strip() or result.stdout.strip())
    return result.stdout


def questions(doc, old):
    # Keep the same question bytes and decision IDs. The panel addresses files by HCOM name.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
    from bindings import controller_questions_path
    workspace = Path(doc['workspace'])
    source = controller_questions_path(workspace, doc['orchestrator'])
    dest = controller_questions_path(workspace, old['hcom_name'])
    if source != dest and source.exists():
        with ask.locked(source), ask.locked(dest):
            if dest.exists() and dest.stat().st_size:
                raise ValueError(f'Use a fresh successor. Refusing to overwrite {dest}')
            source.rename(dest)


def single_line(value):
    return json.dumps(value, ensure_ascii=False) if '\n' in value or '\r' in value else value


def replay_reviews(doc, numbers, imported, flags):
    notes = {entry['note'] for entry in imported['reviews']}
    for i, review in enumerate(doc['reviews'], 1):
        key = review['row']
        note = f"LAT 2 {doc['session_id']} row {key} review {i} at {review['at']}"
        if key not in numbers or note in notes:
            continue
        args = ['review-result', '--row', numbers[key], '--reviewer', review['reviewer'], '--note', note]
        if review['final'] and doc['items'][key - 1]['stage'] == 'impl':
            args.append('--final')
        if review['clean']:
            args.append('--clean')
        for finding in review['findings']:
            args.extend(['--finding', finding[:2] + single_line(finding[2:])])
        for ack in review['rerun_acks']:
            args.extend(['--rerun-ack', ack])
        legacy('ledger', *args, *flags)


def transfer(doc, old, agents, marker):
    dest, owner = old['ledger_path'], old['hcom_name']
    state = json.loads(marker.read_text())
    rows = {r['id']: r for r in doc['items'] if r['status'] not in ('done', 'cancelled')}
    numbers = {key: str(i) for i, key in enumerate(rows, 1)}
    source_owner = watch.resolve(agents, doc['orchestrator'])
    flags = ['--ledger', dest, '--by', owner]
    imported = json.loads(legacy('ledger', 'show', '--json', *flags))
    existing = imported['items']
    if state.get('dest', dest) != dest or len(existing) != len(state.get('cards', [])):
        raise ValueError('Use a fresh empty legacy round or check the interrupted import before retrying.')
    cards = state.setdefault('cards', [])
    state['dest'] = dest
    write(marker, state)
    recipients = {}
    for key, row in rows.items():
        number = numbers[key]
        prior = existing[int(number) - 1] if int(number) <= len(existing) else None
        if prior and prior['status'] in ('done', 'cancelled'):
            continue
        name = row['agent']
        if not name and row['tag']:
            matches = [a for a in agents if agents[a].get('tag') == row['tag']]
            if len(matches) > 1:
                raise ValueError(f"Ambiguous agent tag {row['tag']}")
            name = next(iter(matches), None)
        if name:
            name = watch.resolve(agents, name)
            if name == source_owner:
                name = owner
            if name not in agents or agents[name].get('status') == 'inactive':
                raise ValueError(f'Reconnect worker {name} before continuing rollback.')
        agent = agents.get(name)
        if len(cards) < int(number):
            deps = [numbers[d] for d in row['depends_on'] if d in rows]
            tag = (agent or {}).get('tag') or row['tag'] or f'rollback-{key}'
            args = ['card', '--tasks', old['tasks_path'], '--orchestrator', owner, '--tag', tag,
                    '--ledger', dest, '--ticket', row['ticket'], '--stage', row['stage'],
                    '--next-step', single_line(f"Continue LAT 2 row {key} in {marker.with_suffix('.json')} "
                                               f"{row.get('brief', '')} {' '.join(row['files'])}")]
            if agent:
                args.extend(['--agent', agent['name']])
                if not agent.get('tag'):
                    args.append('--native')
            else:
                args.append('--before-launch')
            for field in ledger.CARD:
                if field != 'tag':
                    value = row[field.replace('-', '_')] or '無'
                    args.append(f'--{field}={single_line(value)}')
            for kind in row['evidence_kinds']:
                args.extend(['--evidence', kind])
            if row['worktree'] and 'commit' in row['evidence_kinds']:
                args.extend(['--repo', str((Path(doc['workspace']) / row['worktree']).resolve())])
            if deps:
                args.extend(['--depends', ','.join(deps)])
            output = legacy('dispatch', *args)
            if f'ledger row: {number}\n' not in output:
                raise ValueError(f'Legacy row numbering changed. Check {dest}')
            cards.append(output.strip().splitlines()[-1].removeprefix('card: '))
            write(marker, state)
        card = cards[int(number) - 1]
        if prior and (prior['agent'] != name or prior['ticket'] != row['ticket'] or
                      prior['stage'] != row['stage'] or not Path(card).is_file()):
            raise ValueError(f'Check changed legacy row {number} before resuming rollback.')
        status = prior and prior['status']
        if status not in ('in_progress', 'blocked') and row['started_at']:
            legacy('ledger', 'start', number, *flags, '--eta', row['estimate'] or '+1h')
        reasons = [b['reason'] for b in row.get('blocks', {}).values()]
        reasons.extend(f'Cancelled LAT 2 dependency {d}' for d in row['depends_on']
                       if doc['items'][d - 1]['status'] == 'cancelled')
        if reasons and status != 'blocked':
            legacy('ledger', 'block', number, *flags, '--reason', ', '.join(reasons))
        if name and name != owner:
            recipients.setdefault(name, []).append(f'{key} -> {number} ({card})')
        print(f'LAT 2 row {key} -> legacy row {number}: {card}')
    replay_reviews(doc, numbers, imported, flags)
    questions(doc, old)
    for name, mapping in recipients.items():
        handover.run('hcom', 'send', '@' + name, '--intent', 'inform', '--name', doc['orchestrator'], '--',
                     f'Controller changed to {owner}. Continue on legacy ledger {dest}. '
                     f'Rows: {", ".join(mapping)}. Do not repeat completed actions.')
    return len(recipients)


def register(groups):
    command = groups.add_parser('rollback', help=__doc__, description=__doc__,
        epilog='Keep the dual-format board helper. Only switch manually if it fails. '
               'The legacy helper cannot display LAT 2 history.')
    command.add_argument('--client', choices=CLIENTS, default='codex')
    action = command.add_mutually_exclusive_group(required=True)
    action.add_argument('--prepare', action='store_true', help='Route new activations to legacy and freeze this round')
    action.add_argument('--legacy-default', action='store_true', help='Route only new sessions to legacy LAT')
    action.add_argument('--restore', action='store_true', help='Allow future LAT 2 activations again')
    action.add_argument('--successor', help='Import into an active empty legacy round, notify workers and retire')
    command.set_defaults(func=rollback)
