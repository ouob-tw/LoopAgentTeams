"""The board choice and saved defaults for a controller's startup grant."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path

import lat_ask_grants as grants
import lat_preauth as preauth


INITIAL = dict(mode='manual', ticket_confirmation=True, assume_defaults=True,
               prototype_decide=True, max_hours=12)
SETTING_KEYS = tuple(INITIAL)
LAUNCH_WINDOW = timedelta(hours=1)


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


def newest_choice(path, name):
    """(time, choice) of the newest recent `launch-mode` line for `name` in one board's log."""
    try:
        stream = path.open(encoding='utf-8', errors='replace')
    except FileNotFoundError:
        return
    chosen = None
    with stream:
        for line in stream:
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if isinstance(item, dict) and item.get('kind') == 'launch-mode' and item.get('hcomName') == name:
                chosen = item
    if (not chosen or chosen.get('mode') not in ('manual', 'unattended')
            or not isinstance(chosen.get('launchId'), str) or not chosen['launchId']):
        return
    try:
        time = datetime.fromisoformat(chosen['time'])
        time = time if time.tzinfo else time.replace(tzinfo=timezone.utc)
        age = grants.now() - time
    except (KeyError, TypeError, ValueError):
        return
    if -timedelta(minutes=1) <= age <= LAUNCH_WINDOW:
        return time, dict(mode=chosen['mode'], source=f'board-launch:{chosen["launchId"]}')


def launch_choice(agent):
    """The newest recent choice made for the name a board launched: in the board's own log or in
    that of the preview board in the folder beside it (`<state folder>-preview`). A preview log
    that cannot be read gives manual, with no `source`: it may hold a choice of manual."""
    state = preauth.board_writes_path().parent
    tag = os.environ.get('HCOM_TAG')
    name = agent if not tag or agent.startswith(f'{tag}-') else f'{tag}-{agent}'
    found = [newest_choice(state / 'sent-log.jsonl', name)]
    try:
        found.append(newest_choice(state.with_name(f'{state.name}-preview') / 'sent-log.jsonl', name))
    except OSError:
        if not found[0]:
            return dict(mode='manual')
    if recent := [item for item in found if item]:
        return max(recent, key=lambda item: item[0])[1]


def claim_choice(state, choice):
    """One board launch belongs to one controller, even across worktrees."""
    from lat_ask import locked
    from lat_session import write
    key = sha256(choice['source'].encode()).hexdigest()
    receipt = state.parents[1] / 'launches' / f'{key}.json'
    with locked(receipt):
        if receipt.exists():
            return json.loads(receipt.read_text()) == state.name
        write(receipt, state.name)
    return True


def prepare(state, record, first_activation):
    from lat_autostart import automated
    if automated():  # Scheduled runs bring their own goal, scope and evidence.
        return
    if (first_activation and (choice := launch_choice(record['agent']))
            and ('source' not in choice or claim_choice(state, choice))):
        record['unattended'] = choice
    lat = preauth.shared_lat_dir(record['workspace'])
    values, problems, _ = resolve_mode(lat, record)
    if problems:
        raise ValueError('; '.join(problems))
    if values['mode']['value'] == 'unattended':
        record['unattended_start'] = True


def apply_duty(record, duty):
    """Complete the pending startup grant at most once, under the normal grant lock."""
    if record.get('unattended_start') is not True:
        return
    from lat_ask import locked
    workspace, sid, number = Path(record['workspace']), record['session_id'], record['round']
    path = grants.file(workspace, sid, number)
    with locked(path):
        if path.exists():
            return
        lat = preauth.shared_lat_dir(workspace)
        values, problems, _ = resolve_mode(lat, record)
        if problems:
            raise ValueError('; '.join(problems))
        if values['mode']['value'] != 'unattended':
            return
        if duty is None:
            return '無人模式，尚待目標。填寫 session duty 的目標與預期結果後，才會開啟授權。'
        mode = values['mode']
        evidence = mode['source'] or str(
            lat / 'preauth.toml' if mode['layer'] == 'project' else preauth.global_path())
        goal, expected = duty
        version = dict(version=1, goal=goal, done=[expected],
                       scope={key: values[key]['value'] for key, _, _ in grants.SCOPES.values()},
                       stop=dict(quota=True, max_hours=values['max_hours']['value']),
                       source='settings-default', evidence=evidence, note='目標由主控擬出',
                       started_at=grants.now().isoformat(), ended_at=None, end_reason=None)
        grants.store(path, sid, number, [version])
        return '已開啟本輪無人授權。'
