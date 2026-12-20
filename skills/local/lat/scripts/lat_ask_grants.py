"""Versioned, round-local grants. Chat proposals need a human answer."""
from datetime import datetime, timedelta, timezone
import json
import re

SCOPES = {'ticket-confirmation': ('ticket_confirmation', 'proxy-confirmed', 'ticket-confirmation'),
          'assumption': ('assume_defaults', 'assumed', 'assume-defaults'),
          'sample': ('prototype_decide', 'prototype-decided', 'prototype')}


def now():
    return datetime.now(timezone.utc)


def file(workspace, sid, number):
    return workspace / '.lat/v2/unattended' / f'{sid}-r{number}.json'


def read(path):
    return json.loads(path.read_text())['versions'] if path.exists() else []


def active(versions):
    if versions and not versions[-1]['ended_at']:
        version = versions[-1]
        end = datetime.fromisoformat(version['started_at']) + timedelta(hours=version['stop']['max_hours'])
        if now() < end:
            return version


def store(path, sid, number, versions):
    from lat_ask import replace
    replace(path, json.dumps(dict(session=sid, round=number, versions=versions), ensure_ascii=False) + '\n')


def close_grant(workspace, sid, number, reason, *, cancel_pending=False):
    from lat_ask import locked
    path = file(workspace, sid, number)
    with locked(path):
        versions = read(path)
        if versions and not versions[-1]['ended_at']:
            versions[-1].update(ended_at=now().isoformat(), end_reason=reason)
            store(path, sid, number, versions)
        elif cancel_pending and not path.exists():
            # An empty journal cancels this round's pending startup without issuing a grant.
            store(path, sid, number, [])


def request(workspace, sid, number, args):
    from lat_ask import save
    if args.max_hours <= 0 or not all(x.strip() for x in [args.goal, *args.done]):
        raise ValueError('Provide a goal, completion criteria and a positive time limit')
    proposal = dict(goal=args.goal, done=args.done, scope={v[0]: k in args.scope for k, v in SCOPES.items()},
                    stop=dict(quota=True, max_hours=args.max_hours))
    card = (f'## 要開啟本輪無人模式嗎？\n\n目標：{args.goal}\n做完條件：{"、".join(args.done)}\n'
            f'可代決：{"、".join(args.scope)}\n額度用完或 {args.max_hours} 小時後停止。\n\n'
            'A. 確認開啟\nB. 先不要')
    extra = f'- grant-request: r{number} {json.dumps(proposal, ensure_ascii=False)}\n'
    key = save(workspace, sid, card, '無人模式', extra=extra)
    print(f'DECIDE: {key} r1')


def command(args):
    from lat_ask import answered, decision, fields, locked, records, session
    workspace, sid, number = session(args)
    path = file(workspace, sid, number)
    record = {}
    if args.op in ('close', 'status'):
        from lat_session import session_path
        record = json.loads(session_path(args.client, sid).read_text())
        if record.get('round', 1) != number:
            raise ValueError('The controller round changed. Retry.')
    if args.op == 'request':
        return request(workspace, sid, number, args)
    if args.op == 'close':
        return close_grant(workspace, sid, number, args.reason,
                           cancel_pending=record.get('unattended_start') is True)
    if args.op == 'review':
        for key, data in records(workspace, sid):
            if data.get('grant', '').startswith(f'r{number} v') and data['status'] in ('proxy-confirmed', 'pending'):
                print(key, data['status'], data['question'], data.get('choice', ''))
        return
    with locked(path):
        versions = read(path)
        version = active(versions)
        if args.op == 'create':
            key = args.evidence
            text = decision(workspace, key).read_text()
            data = fields(text)
            evidence = f'{key} r1'
            prefix = f'r{number} '
            if (version or any(v['evidence'] == evidence for v in versions)
                    or not data.get('grant-request', '').startswith(prefix)
                    or data['version'] != 'r1' or not answered(workspace, sid, key)
                    or not re.search(r'^- 答覆：(A|A[. ]+確認開啟|確認開啟)\n- 來源：', text, re.M)):
                raise ValueError('Request a fresh grant and wait for the user to choose A')
            if versions and not versions[-1]['ended_at']:
                versions[-1].update(ended_at=now().isoformat(), end_reason='time-limit')
            version = dict(json.loads(data['grant-request'][len(prefix):]), version=len(versions) + 1,
                           source='chat', evidence=evidence, started_at=now().isoformat(),
                           ended_at=None, end_reason=None)
            versions.append(version)
            store(path, sid, number, versions)
        state = 'active' if version else 'manual'
        if args.op == 'status' and record.get('unattended_start') is True and not path.exists():
            from lat_unattended_start import resolve_mode
            import lat_preauth
            values, _, _ = resolve_mode(lat_preauth.shared_lat_dir(workspace), record)
            if record.get('status') == 'active' and values['mode']['value'] == 'unattended':
                state = 'pending-goal'
        print(json.dumps(dict(session=sid, round=number, version=version, state=state),
                         ensure_ascii=False))


def configure(subparsers):
    actions = subparsers.add_parser('unattended').add_subparsers(dest='op', required=True)
    proposal = actions.add_parser('request', help='Publish a grant for human confirmation')
    proposal.add_argument('--goal', required=True)
    proposal.add_argument('--done', action='append', required=True)
    proposal.add_argument('--scope', nargs='+', choices=SCOPES, required=True)
    proposal.add_argument('--max-hours', type=int, required=True)
    actions.add_parser('create').add_argument('--evidence', required=True, help='Answered grant request ID')
    actions.add_parser('status')
    actions.add_parser('review')
    actions.add_parser('close').add_argument('--reason', choices=['off', 'quota', 'delivered', 'cancelled',
                                                                'handover'], default='off')
    for action in actions.choices.values():
        action.add_argument('--client', choices=['codex', 'claude', 'agy'], default='codex')
        action.set_defaults(func=command)
