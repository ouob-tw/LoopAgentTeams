"""Transfer a LAT 2 controller and enforce the round retrospective."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys

import lat_ledger
import lat_scope
from lat_session import CLIENTS, board_unbind, session_path, write


def controller(client):
    sid = os.getenv(CLIENTS[client])
    path = session_path(client, sid)
    record = json.loads(path.read_text())
    if (record.get('version'), record.get('client'), record.get('session_id'),
            record.get('status')) != (2, client, sid, 'active'):
        raise ValueError('Activate this LAT 2 session before retrying.')
    return path, record


def run(*args):
    try:
        return subprocess.run(args, text=True, capture_output=True, check=True, timeout=15).stdout
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise ValueError(f'Check {" ".join(args[:3])} and retry: {error}') from error


def verify_successor(agent, record):
    """The session decides, not the name: the successor may have been renamed since it activated."""
    client, sid = agent.get('tool'), agent.get('session_id')
    if client not in CLIENTS or not sid or sid == record['session_id'] or agent.get('status') == 'inactive':
        raise ValueError('Choose a different active LAT 2 session.')
    path = session_path(client, sid)
    try:
        successor = json.loads(path.read_text())
    except FileNotFoundError:
        successor = {}
    if (successor.get('version'), successor.get('client'), successor.get('session_id'),
            successor.get('workspace'), successor.get('status')) != (
                2, client, sid, record['workspace'], 'active'):
        raise ValueError(f'Have {agent["name"]} activate LAT 2 in {record["workspace"]} first.')


def handover(args):
    import lat_watch
    path, record = controller(args.client)
    target = args.successor
    pane = os.getenv('HERDR_PANE_ID')
    if args.close_self and not pane:
        raise ValueError('No HERDR_PANE_ID. Omit --close-self and close this pane manually.')
    ledger = lat_ledger.read(Path(record['ledger']))
    agents = lat_watch.roster()
    sender = lat_watch.address(record['client'], record['session_id'], record['agent'], agents)
    if target not in agents or target == sender:
        raise ValueError('Choose another agent by full name from hcom list.')
    verify_successor(agents[target], record)
    aliases = {a['base_name']: a['name'] for a in agents.values() if a.get('base_name')}
    recipients = set()
    for row in ledger['items']:
        name = row.get('agent')
        if name == record['agent']:
            continue  # This controller's own row, whoever has that name now.
        name = aliases.get(name, name)
        if not name or name == sender:
            continue
        if name not in agents and row['status'] in ('done', 'cancelled'):
            print(f'Already offline: {name} ({row["status"]})')
            continue
        if name not in agents or name.endswith('-'):
            raise ValueError(f'Check ledger recipient {name!r} against hcom list before retrying.')
        recipients.add(name)
    for name in sorted(recipients):
        run('hcom', 'send', '@' + name, '--intent', 'inform', '--name', sender, '--',
            f'Controller changed to {target}. Send reports, questions and reviews to {target}.')
        print(f'Notified {name}', flush=True)
    close_grant(record)
    verify_successor(agents[target], record)
    if ask := sys.modules.get('lat_ask'):
        ask.hand_over(Path(record['workspace']), record['session_id'], agents[target]['session_id'])
    retire(path, record, target, agents[target], len(recipients))
    if args.close_self:
        verify_successor(agents[target], record)
        run('herdr', 'pane', 'close', pane)


def close_grant(record):
    if ask := sys.modules.get('lat_ask'):
        ask.close_grant(Path(record['workspace']), record['session_id'], record['round'], 'handover',
                        cancel_pending=record.get('unattended_start') is True)


def retire(path, record, target, agent, count):
    record.update(status='inactive', successor=target, successor_session=agent['session_id'],
                  successor_client=agent['tool'],
                  ended_at_utc=datetime.now(timezone.utc).isoformat())
    write(path, record)
    board_unbind(record['session_id'])
    # Now, not at the end of the command: --close-self ends this process before that.
    lat_scope.touch(record)
    lat_scope.touch(json.loads(session_path(agent['tool'], agent['session_id']).read_text()))
    lat_scope.flush()
    print(f'Handed over to {target}. Notified {count} agents. Record: {path}', flush=True)


def register(subparsers):
    command = subparsers.add_parser('handover', help='Notify ledger agents and retire this controller')
    command.add_argument('--client', choices=CLIENTS, default='codex')
    command.add_argument('--successor', required=True, help='Full HCOM name of the active successor')
    command.add_argument('--close-self', action='store_true', help='Close this Herdr pane last')
    command.set_defaults(func=handover)
    done = subparsers.add_parser('retro-done', help='Record the current round retrospective or a reason to skip')
    done.add_argument('--client', choices=CLIENTS, default='codex')
    done.add_argument('--by', default='')
    done.add_argument('--summary', default='')
    done.add_argument('--issue', action='append', default=[])
    done.add_argument('--entry', action='append', default=[])
    done.add_argument('--skip-retro', action='store_true')
    done.add_argument('--reason', default='')
    done.set_defaults(func=retro_done)


def retro_done(args):
    path, record = controller(args.client)
    by, summary, reason = args.by.strip(), args.summary.strip(), args.reason.strip()
    if args.skip_retro:
        if not reason or by or summary or args.issue or args.entry:
            raise ValueError('Use --skip-retro only with a nonempty --reason.')
        retro = dict(skipped=True, reason=reason)
    else:
        if not by or by.lstrip('@') in (record['agent'], record['agent'].rsplit('-', 1)[-1]) or not summary or reason:
            raise ValueError('Give another agent’s --by name and --summary, without --reason.')
        retro = dict(by=by, summary=summary, issues=args.issue, entries=args.entry)
    record['retro'] = dict(retro, at=datetime.now(timezone.utc).isoformat())
    write(path, record)
    print(reason or summary)


def nudged(record):
    log = Path(record['workspace']) / '.lat/v2/watch' / record['agent'] / 'nudges.jsonl'
    if not log.exists():
        return False
    start = datetime.fromisoformat(record['started_at_utc']).timestamp()
    excluded = {'alarm-ring', 'cache-keepalive', 'capacity-continue', 'quota-continue'}
    with log.open() as stream:
        for line in stream:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if (isinstance(event, dict) and isinstance(event.get('at'), (int, float))
                    and event['at'] >= start and isinstance(event.get('nudges'), list)
                    and any(isinstance(k, str) and k not in excluded for k in event['nudges'])):
                return True
    return False


def retro_gate(record, ledger):
    """Called by the session delivery check for both DONE and ordinary deactivation."""
    if record.get('retro'):
        return
    hits = []
    if any(p.get('stage') != 'review' for p in ledger.get('problems', [])):
        hits.append('problem')
    impl = {row['id'] for row in ledger['items'] if row.get('stage') == 'impl'}
    for review in ledger.get('reviews', []):
        if (review.get('row') in impl and review.get('final')
                and any(f.startswith(('甲:', '乙:')) for f in review.get('findings', []))):
            hits.append('reopen')
        if review.get('decision'):
            hits.append('review limit')
    if nudged(record):
        hits.append('watch nudge')
    if hits:
        return (f'LAT retrospective required ({", ".join(dict.fromkeys(hits))}). '
                f'Use /hcom-spawn to assign a different vendor to run /retro on '
                f'{record["client"]} {record["session_id"]} and /retro-log 流程. '
                f'Then run retro-done --client {record["client"]} --by NAME --summary TEXT '
                f'[--issue REF] [--entry "retro #N"], or retro-done --client {record["client"]} '
                '--skip-retro --reason TEXT.')
