"""Board grant forms, status and review with a read-only fallback for retired controllers."""
import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys

import bindings
import lat_ask
import lat_ask_grants as grants
import lat_preauth as preauth
from lat_preauth import Refused
from settings import INITIAL

SCOPE_WORDS = {word: key for key, _, word in grants.SCOPES.values()}
SETTING_KEYS = tuple(INITIAL)
SCOPE_LABELS = {'ticket_confirmation': '短流程票代確認', 'assume_defaults': '在固定清單內選預設',
                'prototype_decide': '做樣品再決定'}
SOURCE_LABELS = {'settings-default': '主控擬出（設定預設開啟）', 'board-form': '你在看板開啟',
                 'chat': '你在聊天確認', 'user-edit': '你修改', 'board-task': '你在看板自動化任務設定'}
CLOSE_REASONS = {'off': '使用者關掉', 'quota': '額度用完', 'delivered': '交付',
                 'cancelled': '取消', 'handover': '換班'}
END_LABELS = dict(CLOSE_REASONS, superseded='被新版本取代', **{'time-limit': '時間上限到期',
                                                          'mode-manual': '模式改為人工確認',
                                                          'settings-error': '設定有錯'})
SENT_LOG = 'sent-log.jsonl'
BOARD_EVIDENCE = 'board-action:'
BOARD_REQUEST_OPS = {'board-form': 'create', 'user-edit': 'update'}
# How long before the grant the user's request may have been made.
REQUEST_WINDOW = timedelta(minutes=10)


def legacy(record, workspace, sid, command):
    """Keep the original grant controls for as long as the board's LAT install exists."""
    # Workspace records identify the format, but must never select arbitrary executable code.
    install = Path(os.environ.get('LAT_BOARD_LAT_DIR') or Path.home() / '.agents/skills/lat-legacy')
    tool = install / 'scripts/lat-unattended.py'
    if install.is_absolute() and tool.is_file():
        action = ['review', 'show'] if command == 'review' else [command]
        os.execv(sys.executable, [sys.executable, str(tool), *action, *sys.argv[2:], '--json'])
    if command not in ('review', 'status'):
        raise Refused('找不到舊版 lat-unattended.py，無法修改授權。請檢查 LAT_BOARD_LAT_DIR。')
    lat = preauth.shared_lat_dir(workspace)
    if not (lat / 'sessions' / f'{sid}.json').exists():
        lat = workspace / '.lat'
    number = len(record.get('history', [])) + 1
    path = lat / 'unattended' / f'{sid}-r{number}.json'
    versions = grants.read(path)
    settings, problems, modes = resolve_mode(lat, record)
    mode = settings['mode']
    enabled = record.get('status') == 'active' and mode['value'] == 'unattended'
    current = versions[-1] if versions and not versions[-1]['ended_at'] else None
    observed = grants.now()
    if current and (not enabled or observed >= deadline(versions)):
        # Project the effective end at observation time without changing the old grant.
        limit = deadline(versions)
        current.update(ended_at=limit.isoformat() if observed >= limit else None,
                       end_reason='time-limit' if observed >= limit else 'mode-manual')
        current = None
    if command == 'review':
        result = review(workspace, sid, number, versions, path)
        existing = path.with_name(path.stem + '-review.md')
        if versions and existing.is_file():
            result['path'] = str(existing)
        # Keep the observation clock out of the content hash that triggers board refreshes.
        if versions and not versions[-1]['ended_at'] and versions[-1].get('end_reason') == 'mode-manual':
            result['view']['goals'][-1]['ended_at'] = observed.isoformat()
        return result
    pending = enabled and not versions and (mode['layer'] in ('project', 'global')
              or str(mode.get('source')).startswith('board-launch:'))
    draft = path.with_suffix('.draft.json')
    return dict(status='ok', session=sid, round=number, settings=settings, problems=problems,
                state='active' if current else 'pending-goal' if pending else 'none',
                version=current, ends_at=deadline(versions).isoformat() if current else None,
                draft=json.loads(draft.read_text()) if draft.exists() else None,
                layer_modes=modes, last_end=versions[-1] if versions and not current else None,
                files=list(map(str, [lat / 'sessions' / f'{sid}.json', path, draft,
                                     lat / 'preauth.toml', preauth.global_path()])))


def layer_problems(layer, problems):
    """Problems of one file layer that matter here: all of them when the file could not be
    read at all, else only those of its [unattended] section."""
    if problems and not layer.data:
        return problems
    values = layer.data.get('unattended')
    if values is None:
        return []
    found = preauth.unattended_problems(values, f'{layer.name} layer {layer.location} [unattended]')
    if layer.name == 'global' and isinstance(values, dict) and values.get('mode') == 'follow-global':
        found.append(f'global layer {layer.location}: `mode = "follow-global"` is only for a project')
    return found


def without_follow(layer):
    """The layer as `resolve` reads it, with `mode = "follow-global"` counted as not set."""
    values = preauth.section(layer, ('unattended',)) if layer.present else None
    if values and values.get('mode') == 'follow-global':
        values = {key: value for key, value in values.items() if key != 'mode'}
        return preauth.Layer(layer.name, layer.location, {'unattended': values}, True)
    return layer


def resolve_mode(lat, record):
    """({key: dict(value, layer, source)}, problems). Problems fall back to manual."""
    controller = record.get('unattended', {}) if isinstance(record, dict) else {}
    problems = preauth.unattended_problems(controller, 'session record `unattended`')
    if isinstance(controller, dict) and controller.get('mode') == 'follow-global':
        problems.append('session record `unattended`: `mode = "follow-global"` is only for a project')
    layers = [preauth.Layer('controller', 'session record', {'unattended': controller},
                            isinstance(controller, dict))]
    for name, path in (('project', lat / 'preauth.toml'), ('global', preauth.global_path())):
        layer, found = preauth.file_layer(name, path)
        problems += layer_problems(layer, found)
        layers.append(layer)
    found = preauth.resolve([without_follow(layer) for layer in layers], ('unattended',),
                            SETTING_KEYS)
    values = {key: dict(value=INITIAL[key], layer='default', source=None) for key in SETTING_KEYS}
    values.update({key: dict(value=value, layer=name, source=source)
                   for key, (value, name, source) in found.items()})
    if problems:
        values['mode'] = dict(value='manual', layer='default', source=None)
    modes = {layer.name: (preauth.section(layer, ('unattended',)) or {}).get('mode') for layer in layers}
    return values, problems, modes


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


def review(workspace, sid, number, versions, path):
    """Project common decision records directly. No second copy of the review on disk."""
    if not versions:
        return dict(status='ok', path=None)
    goals = [dict(board_version(v), source_label=SOURCE_LABELS.get(v['source'], v['source']),
                  max_hours=v['stop']['max_hours'],
                  end_label=END_LABELS.get(v['end_reason']),
                  scope=[label for key, label in SCOPE_LABELS.items() if v['scope'].get(key)])
             for v in versions]
    asked, items = [], []
    kinds = {word: kind for _, kind, word in grants.SCOPES.values()}
    for key, data in sorted(lat_ask.records(workspace, sid)):
        match = re.fullmatch(fr'r{number} v(\d+)', data.get('grant', ''))
        if not match:
            continue
        text = lat_ask.decision(workspace, key).read_text()
        heading = re.match(r'^# (.+)', text)
        title = (heading[1].removeprefix(key).strip() if heading else '') or data.get('question', key)
        answer = re.findall(r'^- 答覆：(.+)', text, re.M)
        dates = re.findall(r'^## 答覆（r\d+，[^，]+，(.+)）$', text, re.M)
        answered_at = dates[-1] if dates and answer else None
        kind = kinds.get(data.get('advisor', '').removeprefix('proxy '))
        if kind or data.get('status') == 'parked':
            decision = data.get('decision') or data.get('choice')
            opinions = [dict(who=who, stance=stance, text=why) for who, stance, why in
                        re.findall(r'^(?:- )?(\S+?（[^）]*）)：\s*(agree|disagree)\s*；\s*(.+)', text, re.M)]
            if answer:
                state, label = ('overturned', '已由你推翻') if kind else ('answered', '已由你回覆')
            else:
                state, label = 'open', '照這樣做了' if kind else '等你回覆'
            items.append(dict(id=key, title=title, question=data.get('question'), decision=decision, did=decision,
                              kind=kind or 'parked', grant_version=int(match[1]), opinions=opinions,
                              checks=re.findall(r'^- (.+ ← .+)', text, re.M), sample=data.get('sample'),
                              revert_to=data.get('revert'), state=state, answered_at=answered_at,
                              state_label=f'{label}（{answered_at}）' if answered_at else label,
                              answer=answer[-1] if answer else None))
        elif data.get('status') in ('pending', 'answered', 'approved'):
            asked.append(dict(id=key, title=title, state='open' if data['status'] == 'pending' else 'answered',
                              answered_at=answered_at,
                              answer=answer[-1] if answer else None))
    view = dict(goals=goals, asked=asked, items=items, grant=goals[-1]['goal'])
    return dict(status='ok', path=str(path) if items or asked else None, view=view,
                body_sha=sha256(json.dumps(view, sort_keys=True).encode()).hexdigest())


def journal_command(args, record):
    """Apply the board form to LAT 2 under the same lock as ask and handover."""

    workspace, sid, number = Path(record['workspace']), record['session_id'], record['round']
    path = grants.file(workspace, sid, number)
    if args.command == 'close':
        if not args.reason or record['status'] != 'active':
            raise Refused('Specify an active session and close reason')
        grants.close_grant(workspace, sid, number, args.reason)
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
            result = review(workspace, sid, number, versions, path)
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
    if isinstance(record, bindings.JournalSession):
        result = journal_command(args, record)
    else:
        result = legacy(record, args.workspace, args.session_id, args.command)
    if args.command == 'status' and (result.get('version') or result.get('last_end')):
        directory = Path(record.get('decisions_path') or lat_ask.shared(args.workspace) / 'decisions')
        result['files'] += [str(directory), *map(str, directory.glob('*.md'))]
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps(dict(status='refused', reason=str(error)), ensure_ascii=False))
        sys.exit(1)
