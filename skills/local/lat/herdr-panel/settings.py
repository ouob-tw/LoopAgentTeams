"""Translate the board forms into LAT 2 preauthorization settings edits."""
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import tomllib

from lat_preauth import (ACTIONS, BRANCH_ACTIONS, SUPERSEDED, SWITCHES, Refused, action_settings,
                         advisor_settings, board_writes_path, branch_targets, edit_section, file_layer,
                         global_path, load_layers, locked, project_folder, releases, restore,
                         section, shared_lat_dir, toml_value, validate, write_text_atomic)
from lat_preauth_always import close, close_action, in_effect
from lat_site_locks import LockRefused, ProjectLocks
import lat_spend

from lat_unattended_start import INITIAL

ADVISOR_LISTS = ('may_settle', 'must_ask')
BRANCH_CHANGES = {'branch_targets', 'close_branch_always'}
# Each acts on the lock file, not on a settings file, and names what the user saw of it.
LOCK_CHANGES = {'unlock_site': {'site': str, 'expected_revision': int},
                'repair_site_lock': {'site': str, 'expected_file_sha256': str},
                'reset_corrupt_locks': {'confirm': bool, 'expected_file_sha256': str}}
LOCK_REASONS = {'not-locked': '這個站點已經沒有驗收鎖', 'busy': '這個站點正在部署或解鎖，未變更，請稍後再試',
                'file-corrupt': '鎖檔已損毀，未變更', 'entry-corrupt': '這個站點的鎖已損毀，未解除',
                'not-corrupt': '鎖已恢復正常，未變更'}


def digest(layer):
    """Never attach a newer file's hash to stale settings."""
    try:
        raw = Path(layer.location).read_bytes()
    except FileNotFoundError:
        raw = b''
    if not layer.problems and tomllib.loads(raw.decode()) != layer.data:
        raise Refused('設定檔已被改過，請重新載入')
    return sha256(raw).hexdigest()


def append_board_write(entry):
    path = board_writes_path()
    with locked(path.with_name(f'.{path.name}.lock')):
        try:
            original = path.read_bytes()
        except FileNotFoundError:
            original = None
        entry = dict(at=datetime.now(timezone.utc).isoformat(), kind='board', **entry)
        write_text_atomic(path, (original or b'').decode('utf-8')
                          + json.dumps(entry, ensure_ascii=False) + '\n', expected=original)


def undo_lines(data, edits):
    """What to change by hand to put these edits back, given the settings before them."""
    lines = []
    for table, values in edits.items():
        before = data
        for part in table:
            before = before.get(part, {})
        for key in values:
            head = f'[{".".join(table)}] {key}'
            lines.append(f'{head} 改回 {toml_value(before[key])}' if key in before else f'{head} 移除')
    return lines


def spend_values(layer, is_global):
    """One layer's limits in effect, in dollars; unset ones are left out."""
    try:
        confirmed = lat_spend.approvals()
        found = {key: lat_spend.layer_cents(layer, key, confirmed, is_global=is_global)
                 for key in lat_spend.KEYS}
    except ValueError:
        return {}
    return {key: value / 100 for key, value in found.items() if value is not None}


def usable(layer):
    return layer.present and not layer.problems


def board_view(layer):
    """One layer as the board edits it; no settings when its file has errors."""
    return dict(spend=spend_values(layer, layer.name == 'global') if not layer.problems else {},
                path=layer.location, exists=layer.present, sha256=digest(layer),
                problems=layer.problems,
                actions={name: section(layer, ('actions', name)) or {} for name in ACTIONS}
                if usable(layer) else {},
                advisor=(section(layer, ('advisor',)) or {}) if usable(layer) else {})


def main_checkout(layer):
    """The folder that holds the project's .lat."""
    return Path(layer.location).parent.parent


def branch_view(layers, problems):
    """{branch: its row as the board shows it}, with the standing yeses still open."""
    found = {}
    for branch, row in branch_targets(layers).items():
        entries = [dict(entry, branch=branch) for entry in row.get('always', []) if 'closed_at' not in entry]
        found[branch] = dict(
            site=row.get('site'), require_full_suite=row.get('require_full_suite'),
            **{switch: row[switch] for switch in SWITCHES.values()},
            **{key: row[key] for key in ('hours', 'timezone') if key in row},
            push_always_asks=releases(main_checkout(layers[0]), branch),
            always=[dict(id='/'.join(filter(None, (branch, entry['action'], entry.get('site')))),
                         action=entry['action'], site=entry.get('site'), kinds=entry['kinds'],
                         source=entry['source'], at=entry['at'],
                         in_effect=not problems and in_effect(layers, entry['action'], entry))
                    for entry in entries])
    return found


def site_locks_view(layers, top, root):
    """The locks of a project with [branch_targets]; None for any other."""
    if root is None or branch_targets(layers) is None:
        return None
    return ProjectLocks(layers, top, root).state()


def board_settings(workspace=None):
    """Each layer's own settings and the merged result; the project layer needs a workspace."""
    layers, problems, top, root = load_layers(workspace)
    def origin_of(found):
        return {key: dict(value=value, layer=name, source=source)
                for key, (value, name, source) in found.items()}

    views = dict(project=board_view(layers[0]), **{'global': board_view(layers[1])})
    if root is None:
        del views['project']
    elif usable(layers[0]) and branch_targets(layers) is not None:
        views['project'].update(
            sites={name: dict(url=site['url'], production=site.get('production', False))
                   for name, site in (section(layers[0], ('sites',)) or {}).items()},
            branch_targets=branch_view(layers, problems))
    # A file with errors makes every check ask, so nothing it says is in effect.
    return dict(status='ok', layers=views, problems=problems, spend=lat_spend.summary(),
                schema_mode='legacy' if branch_targets(layers) is None else 'branch_targets',
                site_locks=site_locks_view(layers, top, root),
                effective=dict(actions={}, advisor={}) if problems else dict(
                    actions={name: origin_of(action_settings(layers, name)) for name in ACTIONS},
                    advisor=origin_of(advisor_settings(layers))),
                project_advisor=bool(layers[0].present and 'advisor' in layers[0].data))


def board_text(value, what):
    if not isinstance(value, str) or not value.strip():
        raise Refused(f'{what}不能是空白')
    return value.strip()


def board_list(value, what, *, single_word=False):
    if not isinstance(value, list):
        raise Refused(f'{what}必須是清單')
    items = [board_text(item, what) for item in value]
    if single_word and any(len(item.split()) > 1 for item in items):
        raise Refused(f'{what}不能有空白字元')
    return list(dict.fromkeys(items)) or None


def board_section_edits(current, wanted, cleaners, name):
    """{key: new value or None} for what `wanted` changes from `current`."""
    if not isinstance(wanted, dict):
        raise Refused(f'{name} 的改動格式不對')
    values = {}
    for key, value in wanted.items():
        if key not in cleaners:
            raise Refused(f'{name} 不能設定 {key}')
        value = None if value is None else cleaners[key](value)
        if value != current.get(key):
            values[key] = value
    return values


def board_allow(value):
    if type(value) is not bool:
        raise Refused('allow 必須是 true 或 false')
    return value


def board_switch(value):
    if type(value) is not bool:
        raise Refused('自動化開關必須是 true 或 false')
    return value


def board_amount(value):
    if type(value) not in (int, float) or not 0 <= value <= 1_000_000:
        raise Refused('花費上限必須是 0 以上的金額')
    return value


def board_target(value):
    if not isinstance(value, str):
        raise Refused('測試環境必須是文字')
    return value.strip() or None


def branch_edits(layer, data, changes, checkout):
    """Edits for {branch_targets: {branch: {switch: bool}}} and close_branch_always: {branch, action}.
    Turning a switch off, also one that is off, closes that action's standing yeses on that branch."""
    rows = data.get('branch_targets')
    switched, closing = changes.get('branch_targets', {}), changes.get('close_branch_always')
    if layer != 'project' or rows is None:
        raise Refused('這個專案沒有分支部署表')
    if not isinstance(switched, dict):
        raise Refused('改動格式不對')
    edits, at = {}, datetime.now(timezone.utc).isoformat(timespec='seconds')

    def row_of(branch):
        if branch not in rows:
            raise Refused(f'分支部署表沒有 {branch}')
        return rows[branch]

    def end(branch, action):
        table = ('branch_targets', branch)
        before = edits.get(table, {}).get('always', row_of(branch).get('always', []))
        after = close_action(before, action, at)
        if after != before:
            edits.setdefault(table, {})['always'] = after
        return after != before

    for branch, wanted in switched.items():
        row = row_of(branch)
        values = board_section_edits(row, wanted, dict.fromkeys(SWITCHES.values(), board_switch), branch)
        if values.get('auto_deploy') and 'site' not in row:
            raise Refused(f'{branch} 沒有部署站點，不能自動部署')
        if values.get('auto_push') and releases(checkout, branch):
            raise Refused(f'推送正式分支 {branch} 一律要問，不能改成自動')
        if values:
            edits[('branch_targets', branch)] = values
        for action, switch in SWITCHES.items():
            if wanted.get(switch) is False:
                end(branch, action)
    if closing is not None:
        if not isinstance(closing, dict) or closing.keys() != {'branch', 'action'} \
                or not isinstance(closing['branch'], str) or closing['action'] not in list(SWITCHES):
            raise Refused('改動格式不對')
        end(closing['branch'], closing['action'])
    return edits


def board_edits(layer, data, changes, spend=None, checkout=None):
    """Turn the board's {actions: {name: {key: value or null}}, advisor: {…}} into edits holding
    only what differs from the file. It offers only what the board may set on this layer."""
    if not isinstance(changes, dict) or changes.keys() - {
            'actions', 'advisor', 'spend', *BRANCH_CHANGES}:
        raise Refused('改動格式不對')
    edits = branch_edits(layer, data, changes, checkout) if changes.keys() & BRANCH_CHANGES else {}
    actions = changes.get('actions', {})
    if not isinstance(actions, dict):
        raise Refused('改動格式不對')
    for action, wanted in actions.items():
        if action not in ACTIONS:
            raise Refused(f'{action} 不能預先授權')
        if layer == 'project' and action in SUPERSEDED and 'branch_targets' in data:
            raise Refused(f'這個專案改用分支部署表，{action} 的舊設定不生效')
        cleaners = dict(allow=board_allow)
        if action in BRANCH_ACTIONS:
            cleaners['branches'] = lambda value: board_list(value, '分支名稱', single_word=True)
        if action == 'deploy-test' and layer == 'project':
            cleaners['target'] = board_target
        current = data.get('actions', {}).get(action, {})
        closing = wanted.get('close') if isinstance(wanted, dict) else None
        if closing is not None:
            wanted = {key: value for key, value in wanted.items() if key != 'close'}
            if layer != 'project' or not isinstance(closing, list) or not all(isinstance(x, str) for x in closing):
                raise Refused('自動同意只能在專案設定逐項關閉')
        if values := board_section_edits(current, wanted, cleaners, action):
            edits[('actions', action)] = values
        if layer == 'project' and wanted.get('allow') is False:
            closing = None  # Told to ask: every earlier standing yes of this action ends.
        elif not closing:
            continue
        if 'always' in current:
            at = datetime.now(timezone.utc).isoformat(timespec='seconds')
            entries = close(current.get('always', []), closing, at)
            if entries != current.get('always', []):
                edits.setdefault(('actions', action), {})['always'] = entries
    if 'advisor' in changes:
        if layer != 'global':
            raise Refused('參謀範圍只能在全域設定修改')
        cleaners = {key: lambda value: board_list(value, '參謀範圍') for key in ADVISOR_LISTS}
        if values := board_section_edits(data.get('advisor', {}), changes['advisor'], cleaners,
                                         'advisor'):
            edits[('advisor',)] = values
    if 'spend' in changes:
        # Compared with what is in effect, so saving a hand-written amount confirms it.
        cleaners = {key: board_amount for key in lat_spend.KEYS}
        if values := board_section_edits(spend or {}, changes['spend'], cleaners, 'spend'):
            edits[('spend',)] = values
    return edits


def unattended_settings(projects):
    def view(name, path):
        layer, layer.problems = file_layer(name, path)
        return dict(path=str(path), exists=layer.present, sha256=digest(layer),
                    problems=layer.problems, values=section(layer, ('unattended',)) or {})
    found = {}
    for root in projects:
        try:
            base = shared_lat_dir(project_folder(root))
        except Refused:
            continue
        found[base] = dict(root=str(base.parent), name=base.parent.name,
                           **view('project', base / 'preauth.toml'))
    return {'status': 'ok', 'initial': INITIAL, 'global': view('global', global_path()),
            'projects': list(found.values())}


def lock_write(layer, workspace, changes):
    """Release, repair or reset the site locks as the user saw them. A refusal because they are no longer so
    is a conflict and brings the present ones."""
    [name] = changes
    given, fields = changes[name], LOCK_CHANGES[name]
    if layer != 'project' or not isinstance(given, dict) or given.keys() != fields.keys() or any(
            type(given[key]) is not kind for key, kind in fields.items()) or given.get('confirm') is False:
        return dict(status='invalid', reason='沒有變更：驗收鎖的操作格式不對', problems=[])
    layers, _, top, root = load_layers(workspace)
    if root is None:
        return dict(status='invalid', reason=f'沒有變更：{workspace} 不是專案資料夾', problems=[])
    locks = ProjectLocks(layers, top, root)
    try:
        if name == 'unlock_site':
            locks.unlock(given['site'], given['expected_revision'], 'the board')
        elif name == 'repair_site_lock':
            locks.repair(given['site'], given['expected_file_sha256'], 'the board')
        else:
            locks.reset(given['expected_file_sha256'], 'the board')
    except LockRefused as error:
        stale = '驗收鎖已更新為新版本，未解除' if name == 'unlock_site' else '鎖檔已更新，未覆蓋'
        reason = stale if error.code == 'stale' else LOCK_REASONS.get(error.code)
        return dict(status='conflict' if reason else 'invalid', reason=reason or f'沒有變更：{error}',
                    problems=[], site_locks=locks.state())
    except (OSError, ValueError) as error:
        return dict(status='error', reason=f'未完成：{error}', problems=[], site_locks=locks.state())
    return dict(status='ok', changes=[], settings=board_settings(workspace))


def board_write(layer, workspace, expected_sha256, changes, *, unattended=False):
    if not unattended and isinstance(changes, dict) and len(changes) == 1 and changes.keys() <= LOCK_CHANGES.keys():
        return lock_write(layer, workspace, changes)
    if unattended and (not isinstance(changes, dict) or not changes or changes.keys() - INITIAL.keys()):
        return dict(status='refused', reason=f'--changes must set some of {", ".join(INITIAL)}')
    try:
        target = global_path() if layer == 'global' else shared_lat_dir(project_folder(workspace)) / 'preauth.toml'
        with locked(target.with_name(f'.{target.name}.lock')):
            result = save(layer, target, expected_sha256, changes, unattended)
    except (ValueError, OSError) as error:
        return dict(status='invalid', reason=f'沒有寫入：{error}', problems=[])
    if result['status'] == 'ok' and not unattended:
        result['settings'] = board_settings(workspace)
    return result


def save(layer, target, expected_sha256, changes, unattended):
    loaded, problems = file_layer(layer, target)
    if problems:
        return dict(status='invalid', reason='設定檔有錯，沒有寫入，修好檔案後重新載入', problems=problems)
    try:
        before = target.read_bytes()
    except FileNotFoundError:
        before = None
    text = (before or b'').decode()
    original = loaded.data
    if sha256(before or b'').hexdigest() != expected_sha256 or tomllib.loads(text) != original:
        return dict(status='conflict', reason='設定檔已被改過，沒有寫入，請重新載入', problems=[])
    if unattended:
        if layer == 'global' and changes.get('mode') == 'follow-global':
            raise Refused('只有專案可以跟隨全域設定')
        current = original.get('unattended', {})
        diff = {k: v for k, v in changes.items() if v != current.get(k) or type(v) != type(current.get(k))}
        edits = {('unattended',): diff} if diff else {}
    else:
        edits = board_edits(layer, original, changes, spend_values(loaded, layer == 'global'), main_checkout(loaded))
    if not edits:
        return dict(status='ok', changes=[])
    stamp = f'board:{datetime.now(timezone.utc).isoformat(timespec="seconds")}'
    def closed_by(table, entries):
        before = original.get(table[0], {}).get(table[-1], {}).get('always', [])
        return [entry.get('branch') or entry.get('target') or entry.get('action') or table[-1]
                for entry in entries if entry not in before]
    listed = [dict(section='.'.join(table), key=k, value=v, **(
                  dict(closed=closed_by(table, v)) if k == 'always' else {}))
              for table, values in edits.items() for k, v in values.items()]
    expected = tomllib.loads(text)
    for table, values in edits.items():
        if values.keys() != {'always'}:  # each standing yes keeps its own source
            values['source'] = stamp
        text = edit_section(text, table, values)
        dest = expected
        for part in table:
            dest = dest.setdefault(part, {})
        for k, v in values.items():
            if v is None:
                dest.pop(k, None)
            else:
                dest[k] = v
    if tomllib.loads(text) != expected or validate(expected, str(target)):
        raise Refused('設定格式不符，沒有寫入')
    written = write_text_atomic(target, text, expected=before)
    try:
        append_board_write(dict(layer=layer, file=str(target), changes=listed, source=stamp))
    except (OSError, ValueError) as error:
        # A write the report cannot list must not stay in effect.
        try:
            restore(target, before, written)
        except (OSError, ValueError) as undo:
            try:
                current = target.read_text(encoding='utf-8')
            except (OSError, UnicodeDecodeError) as unread:
                current = f'（讀不到：{unread}）'
            return dict(status='restore_failed', current=current,
                        to_undo=undo_lines(original, edits),
                        reason=f'紀錄寫不進去（{error}），也無法還原（{undo}），請手動改回 {target}')
        return dict(status='log_failed', reason=f'紀錄寫不進去（{error}），設定已還原')
    if ('spend',) in edits:
        try:
            lat_spend.approve(target, {k: v for k, v in edits[('spend',)].items() if k != 'source'})
        except (OSError, ValueError) as error:
            # Without the user's copy the new amounts are not in effect; put the file back too.
            restore(target, before, written)
            return dict(status='log_failed', reason=f'上限沒有記下（{error}），設定已還原')
    return dict(status='ok', changes=listed, source=stamp)
