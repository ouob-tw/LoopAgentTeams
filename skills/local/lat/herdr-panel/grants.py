"""Board grant forms, status and review."""
import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

import bindings
import lat_ask
import lat_ask_grants as grants
from lat_deletion import deleted, describe
import lat_preauth as preauth
from lat_preauth import Refused
from lat_unattended_start import resolve_mode

SCOPE_WORDS = {word: key for key, _, word in grants.SCOPES.values()}
SCOPE_LABELS = {'ticket_confirmation': '短流程票代確認', 'assume_defaults': '在固定清單內選預設',
                'prototype_decide': '做樣品再決定'}
SOURCE_LABELS = {'board-form': '你在看板開啟', 'chat': '你在聊天確認', 'user-edit': '你修改',
                 'board-task': '你在看板自動化任務設定', 'settings-default': '啟動設定'}
CLOSE_REASONS = {'off': '使用者關掉', 'quota': '額度用完', 'delivered': '交付',
                 'cancelled': '取消', 'handover': '換班'}
END_LABELS = dict(CLOSE_REASONS, superseded='被新版本取代', **{'time-limit': '時間上限到期'})
SENT_LOG = 'sent-log.jsonl'
BOARD_EVIDENCE = 'board-action:'
BOARD_REQUEST_OPS = {'board-form': 'create', 'user-edit': 'update'}
# How long before the grant the user's request may have been made.
REQUEST_WINDOW = timedelta(minutes=10)


def parse(value):
    moment = datetime.fromisoformat(value)
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def anchor(versions):
    """The first version of the current continuous grant: walk back from the latest version while
    the previous one ended as `superseded` (an update). A grant that ended any other way starts a
    new chain, so a create after an expiry or close counts its time limit from itself."""
    index = len(versions) - 1
    while index > 0 and versions[index - 1].get('end_reason') == 'superseded':
        index -= 1
    return versions[index]


def deadline(versions):
    """When the open version's time limit runs out, counted from the current grant's anchor."""
    return parse(anchor(versions)['started_at']) + timedelta(
        hours=versions[-1]['stop']['max_hours'])


def board_request_problem(session, versions, evidence, source, version):
    """A board-form or user-edit version cites `board-action:<ID>`: the request line the board
    wrote to its log when a signed-in device sent the form. It must be for this controller and
    this kind of change, hold the same content, be recent, and not be cited by another version."""
    if not evidence.startswith(BOARD_EVIDENCE):
        return f'{source} evidence must be `{BOARD_EVIDENCE}<ID>` from the board\'s action log'
    if any(old.get('evidence') == evidence for old in versions):
        return f'{evidence} is already cited by an earlier version'
    wanted = evidence.removeprefix(BOARD_EVIDENCE)
    path = preauth.board_writes_path().with_name(SENT_LOG)
    try:
        lines = path.read_text(encoding='utf-8', errors='replace').splitlines()
    except FileNotFoundError:
        lines = []
    entry = None
    for line in lines:
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict) and item.get('kind') == 'unattended-request' \
                and item.get('id') == wanted:
            entry = item
    if entry is None:
        return f'no board request {wanted} in {path}'
    if entry.get('controllerId') != session:
        return f'board request {wanted} is for controller {entry.get("controllerId")}, not {session}'
    if entry.get('op') != BOARD_REQUEST_OPS[source]:
        return f'board request {wanted} is a {entry.get("op")}, not a {BOARD_REQUEST_OPS[source]}'
    sent = dict(goal=entry.get('goal'), done=entry.get('done'), scope=entry.get('scope'),
                max_hours=entry.get('maxHours'))
    given = dict(goal=version['goal'], done=version['done'], scope=version['scope'],
                 max_hours=version['stop']['max_hours'])
    differs = [key for key in given if sent[key] != given[key]]
    if differs:
        return f'board request {wanted} has another {", ".join(differs)} than this version'
    try:
        moment = parse(entry['time'])
    except (KeyError, TypeError, ValueError):
        return f'board request {wanted} has no readable time'
    if not timedelta(minutes=-1) <= grants.now() - moment <= REQUEST_WINDOW:
        return (f'board request {wanted} was made at {entry["time"]}, not within '
                f'{REQUEST_WINDOW.seconds // 60} minutes before now')
    return None


def scope_of(words):
    if words == ['none']:
        return {key: False for key in SCOPE_WORDS.values()}
    if 'none' in words:
        raise Refused('--scope none cannot go with other scopes')
    return {key: word in words for word, key in SCOPE_WORDS.items()}


def text_list(values):
    return [value.strip() for value in values or [] if value and value.strip()]


def board_version(version):
    """The board displays the edit time. LAT 2 uses started_at to enforce the time limit."""
    if version and 'effective_at' in version:
        return dict(version, started_at=version['effective_at'])
    return version


def ballot_opinions(text, chosen):
    """Every advisor's last vote of the record's `## Ballots` log, dissent and a failed ballot
    included, or [] when it has none. A vote counts as agreeing when it is the chosen answer: the
    option letter, or the whole free-text answer. A failed ballot is `missing`, not dissent."""
    section = re.search(r'^## Ballots\n(.*?)(?=^## |\Z)', text, re.M | re.S)
    if not section:
        return []
    chosen = chosen.strip()
    final = {}
    for _, tool, model, vote, _, why in re.findall(r'^- (\d+) (\S+) (\S+) (.+?) must_ask=(\S+) — (.*)$', section[1], re.M):
        final[(tool, model)] = (vote, why)
    opinions = []
    for (tool, model), (vote, why) in final.items():
        if vote == 'failed':
            stance, why = 'missing', ''
        else:
            stance = 'agree' if vote == chosen or chosen.startswith(vote + ' ') else 'disagree'
        opinions.append(dict(who=f'{tool}（{tool} {model}）', stance=stance, vote=None if vote == 'failed' else vote, text=why))
    return opinions


def legacy_opinions(text, chosen):
    """Records from before the ballot log: `- tool（投 A），model：reason`."""
    letter = chosen.split(' ', 1)[0]
    return [dict(who=f'{tool}，{model}', stance='agree' if tool.endswith(f'（投 {letter}）') else 'disagree', text=why)
            for tool, model, why in re.findall(r'^- (\S+?（[^）]*）)，([^：\n]+)：(.+)', text, re.M)]


def settled_item(key, data, text, title, since):
    """An advisor-resolved decision of this round as a review item (#984), or None. Its record
    carries no grant, so the round is told by when it was asked."""
    asked_at = parse(data['asked-at']) if re.match(r'\d{4}-', data.get('asked-at', '')) else None
    began = parse(since) if since else None
    overturned = 'overturned-at' in data
    if ((data.get('status') != 'advisor-resolved' and not overturned) or 'choice' not in data
            or (began and asked_at and asked_at < began)):
        return None
    opinions = ballot_opinions(text, data['choice']) or legacy_opinions(text, data['choice'])
    decision = data['choice'].strip()
    return dict(id=key, title=title, question=data.get('question'), decision=decision, kind='advisor-resolved',
                grant_version=0, opinions=opinions, checks=[], sample=None, revert_to=None,
                state='overturned' if overturned else 'open', cost=data.get('cost-usd'),
                restore=describe(data), deletes=deleted(data),
                state_label=data.get('settled-by', '照這樣做了'),
                answered_at=data.get('overturned-at'),
                answer=preauth.recorded(text.split('\n')) or None)


def review(workspace, sid, number, versions, path, since=None):
    """Project common decision records directly. No second copy of the review on disk.
    ``settlements``: the round's advisor-resolved decisions, with or without a grant (#984)."""
    goals = [dict(board_version(v), source_label=SOURCE_LABELS.get(v['source'], v['source']),
                  max_hours=v['stop']['max_hours'],
                  end_label=END_LABELS.get(v['end_reason']),
                  scope=[label for key, label in SCOPE_LABELS.items() if v['scope'].get(key)])
             for v in versions]
    asked, items, settlements = [], [], []
    kinds = {word: kind for _, kind, word in grants.SCOPES.values()}
    for key, data in sorted(lat_ask.records(workspace, sid)):
        match = re.fullmatch(fr'r{number} v(\d+)', data.get('grant', ''))
        if not match and data.get('status') != 'advisor-resolved' and 'overturned-at' not in data:
            continue
        text = lat_ask.decision(workspace, key).read_text()
        heading = re.match(r'^# (.+)', text)
        title = (heading[1].removeprefix(key).strip() if heading else '') or data.get('question', key)
        settled = settled_item(key, data, text, title, since)
        if settled:
            settlements.append(settled)
        if not match:
            continue
        answer = preauth.recorded(text.split('\n'))
        dates = re.findall(r'^## 答覆（r\d+，[^，]+，(.+)）$', text, re.M)
        answered_at = dates[-1] if dates and answer else None
        kind = kinds.get(data.get('advisor', '').removeprefix('proxy '))
        cost = data.get('cost-usd')
        if kind:
            decision = data.get('decision') or data.get('choice')
            opinions = [dict(who=who, stance=stance, text=why) for who, stance, why in
                        re.findall(r'^(?:- )?(\S+?（[^）]*）)：\s*(agree|disagree)\s*；\s*(.+)', text, re.M)]
            state, label = ('overturned', '已由你推翻') if answer else ('open', '照這樣做了')
            ballots = ballot_opinions(text, data.get('choice', ''))
            items.append(dict(id=key, title=title, ballots=ballots, question=data.get('question'), decision=decision, did=decision,
                              kind=kind, grant_version=int(match[1]), opinions=opinions, cost=cost,
                              checks=re.findall(r'^- (.+ ← .+)', text, re.M), sample=data.get('sample'),
                              revert_to=data.get('revert'), state=state, answered_at=answered_at,
                              state_label=f'{label}（{answered_at}）' if answered_at else label,
                              answer=answer or None))
        elif data.get('status') in ('pending', 'answered', 'approved'):
            asked.append(dict(id=key, title=title, state='open' if data['status'] == 'pending' else 'answered',
                              answered_at=answered_at,
                              answer=answer or None))
    view = dict(goals=goals, asked=asked, items=items, settlements=settlements,
                grant=goals[-1]['goal'] if goals else '')
    return dict(status='ok', path=str(path) if items or asked or settlements else None, view=view,
                body_sha=sha256(json.dumps(view, sort_keys=True).encode()).hexdigest())


def journal_command(args, record):
    """Apply the board form to LAT 2 under the same lock as ask and handover."""

    workspace, sid, number = Path(record['workspace']), record['session_id'], record['round']
    path = grants.file(workspace, sid, number)
    if args.command == 'close':
        if not args.reason or record['status'] != 'active':
            raise Refused('Specify an active session and close reason')
        grants.close_grant(workspace, sid, number, args.reason,
                           cancel_pending=record.get('unattended_start') is True)
        return dict(status='ok')
    with lat_ask.locked(path):
        if bindings.session_record(workspace, sid) != record:
            raise Refused('Session changed. Reload before retrying.')
        versions = grants.read(path)
        current = grants.active(versions) if record['status'] == 'active' else None
        if not current and versions and not versions[-1]['ended_at'] and record['status'] == 'active':
            versions[-1].update(ended_at=deadline(versions).isoformat(), end_reason='time-limit')
            grants.store(path, sid, number, versions)
        if args.command == 'status':
            mode = 'unattended' if current else 'manual'
            lat = preauth.shared_lat_dir(workspace)
            settings, problems, modes = resolve_mode(lat, record)
            modes['controller'] = mode
            overrides = dict(mode=mode)
            if current:
                overrides.update(current['scope'], max_hours=current['stop']['max_hours'])
            for key, value in overrides.items():
                settings[key] = dict(value=value, layer='controller')
            result = dict(status='ok', session=sid, round=number, state='active' if current else 'none',
                          version=board_version(current), layer_modes=modes, problems=problems,
                          settings=settings, files=[record['state_path'], str(path),
                                                    str(lat / 'preauth.toml'), str(preauth.global_path())],
                          last_end=board_version(versions[-1]) if versions and not current else None,
                          ends_at=deadline(versions).isoformat() if current else None)
        elif args.command == 'review':
            result = review(workspace, sid, number, versions, path, record.get('started_at_utc'))
        elif record['status'] != 'active':
            raise Refused('Only an active session can change its grant')
        else:
            if (args.command == 'update') != bool(current):
                raise Refused('Grant changed. Reload before retrying.')
            if (BOARD_REQUEST_OPS.get(args.source) != args.command or not args.evidence
                    or not (args.goal or '').strip() or not text_list(args.done) or not args.scope
                    or not args.max_hours or args.max_hours < 1):
                raise Refused('A complete signed-in board request is required')
            moment = grants.now()
            # LAT 2 computes expiry from started_at on the latest version. Editing must
            # preserve the original start, otherwise every edit extends the time limit.
            began = current['started_at'] if current else moment.isoformat()
            if moment >= parse(began) + timedelta(hours=args.max_hours):
                raise Refused('The new time limit has already elapsed')
            version = dict(version=len(versions) + 1, goal=args.goal.strip(), done=text_list(args.done),
                           scope=scope_of(args.scope), stop=dict(quota=True, max_hours=args.max_hours),
                           source=args.source, evidence=args.evidence, started_at=began,
                           ended_at=None, end_reason=None)
            problem = board_request_problem(sid, versions, args.evidence, args.source, version)
            if problem:
                raise Refused(problem)
            if current:
                current.update(ended_at=moment.isoformat(), end_reason='superseded')
                version['effective_at'] = moment.isoformat()
            grants.store(path, sid, number, [*versions, version])
            result = dict(status='ok', created=board_version(version))
    return result


def no_record(args):
    """A session without a LAT record has no grant, and nothing here can give it one."""
    if args.command == 'review':
        return dict(status='ok', path=None)
    if args.command != 'status':
        raise Refused('這個主控沒有 LAT 紀錄，無法修改授權')
    settings, problems, modes = resolve_mode(preauth.shared_lat_dir(args.workspace), {})
    return dict(status='ok', session=args.session_id, round=1, state='none', version=None, last_end=None,
                ends_at=None, settings=settings, layer_modes=modes, problems=problems, files=[])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['status', 'review', 'create', 'update', 'close'])
    parser.add_argument('--workspace', required=True, type=Path)
    parser.add_argument('--session-id', required=True)
    parser.add_argument('--goal')
    parser.add_argument('--done', action='append')
    parser.add_argument('--max-hours', type=int)
    parser.add_argument('--scope', nargs='+', choices=[*SCOPE_WORDS, 'none'])
    parser.add_argument('--source', choices=BOARD_REQUEST_OPS)
    parser.add_argument('--evidence')
    parser.add_argument('--reason', choices=CLOSE_REASONS)
    args = parser.parse_args()
    record = bindings.session_record(args.workspace, args.session_id)
    if record is None:
        return no_record(args)
    result = journal_command(args, record)
    if args.command == 'status':
        directory = Path(record['decisions_path'])
        result['files'] += [str(directory), *map(str, directory.glob('*.md'))]
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps(dict(status='refused', reason=str(error)), ensure_ascii=False))
        sys.exit(1)
