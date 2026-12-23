"""Limits on new spending that two advisors may approve, and what has been booked (#1047).

A limit is written in preauth.toml ([spend]) and confirmed by the user's save on the board, which
keeps its own copy here. The lower of the two applies, so editing the file can lower a limit and
never raise it. Both files are per host, whichever project or board asks."""
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_FLOOR
import json
import os
from pathlib import Path
import uuid
from zoneinfo import ZoneInfo

import lat_preauth as preauth

KEYS = preauth.SPEND_KEYS
ZONE = ZoneInfo('Asia/Taipei')  # the month of the user's bill


def state(name):
    base = os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'
    return Path(base) / 'lat' / name


def approved_path():
    return state('spend-approved.json')


def ledger_path():
    return state('spend.jsonl')


def cents(value, rounding=ROUND_CEILING):
    """A dollar amount as whole cents; a cost rounds up and a limit rounds down."""
    try:
        amount = Decimal(str(value).strip())
    except InvalidOperation:
        raise ValueError(f'{value} is not a dollar amount') from None
    if not amount.is_finite() or amount < 0 or amount > 1_000_000:
        raise ValueError(f'{value} is not a dollar amount')
    return int((amount * 100).to_integral_value(rounding=rounding))


def dollars(amount):
    return f'US${amount // 100}.{amount % 100:02d}'


def approvals():
    """{settings file: {key: amount}} as the user's saves on the board left them."""
    try:
        found = json.loads(approved_path().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        raise ValueError(f'cannot read {approved_path()} ({error})') from None
    if not isinstance(found, dict) or not all(isinstance(v, dict) for v in found.values()):
        raise ValueError(f'{approved_path()} has the wrong shape')
    return found


def approve(file, values):
    """Keep what the user just saved for one settings file; None removes that limit."""
    path = approved_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with preauth.locked(path.with_name(f'.{path.name}.lock')):
        found = approvals()
        kept = found.setdefault(str(file), {})
        for key, value in values.items():
            if value is None:
                kept.pop(key, None)
            else:
                kept[key] = value
        preauth.write_text_atomic(path, json.dumps(found) + '\n')


def layer_cents(layer, key, confirmed, *, is_global):
    """One layer's limit, or None for none. The global one needs the file and the user's save;
    a project one only lowers, so either is enough and the lower applies."""
    written = (preauth.section(layer, ('spend',)) or {}).get(key) if layer.present else None
    saved = confirmed.get(layer.location, {}).get(key)
    values = [cents(v, ROUND_FLOOR) for v in (written, saved) if v is not None]
    if is_global and len(values) < 2:
        return None
    return min(values, default=None)


def project_of(workspace):
    """The name a project's bookings carry: its shared .lat, the same from every worktree."""
    root = preauth.locate_project(workspace)[0] if workspace else None
    return str(preauth.shared_lat_dir(root).resolve()) if root else ''


def limits(workspace):
    """{key: cents} in effect, the global month under `per_month_usd` and the project's own monthly
    one, or None, under `project_month_usd`; ValueError says why nothing may be spent unasked."""
    layers, problems, _, _ = preauth.load_layers(workspace)
    if problems:
        raise ValueError('; '.join(problems))
    project, global_layer = layers
    confirmed = approvals()
    found = {}
    for key in KEYS:
        top = layer_cents(global_layer, key, confirmed, is_global=True)
        if top is None:
            raise ValueError(f'the user has not set {key} on the board')
        own = layer_cents(project, key, confirmed, is_global=False)
        if key == 'per_case_usd':
            found[key] = top if own is None else min(top, own)
        else:
            found[key], found['project_month_usd'] = top, own
    return found


def month_of(moment):
    return moment.astimezone(ZONE).strftime('%Y-%m')


def now():
    return datetime.now(timezone.utc)


def booked(month, project=None):
    """Cents booked in one Taipei month, by every project on this host or by one; a line that cannot
    be read makes the total unknown."""
    try:
        lines = ledger_path().read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return 0
    total = 0
    for number, line in enumerate(lines, 1):
        try:
            entry = json.loads(line)
            if month_of(datetime.fromisoformat(entry['at'])) == month:
                if type(entry['cents']) is not int or entry['cents'] < 0:
                    raise ValueError
                total += entry['cents'] if project in (None, entry['project']) else 0
        except (ValueError, KeyError, TypeError):
            raise ValueError(f'{ledger_path()} line {number} cannot be read') from None
    return total


def over(cost, found, used, own):
    """Why `cost` cents is not within the limits, in the words the user reads; None when it is.
    `used`: this month by every project; `own`: by this one."""
    case, month, project = found['per_case_usd'], found['per_month_usd'], found['project_month_usd']
    if cost > case:
        return f'本次花費 {dollars(cost)} 超過單次上限 {dollars(case)}'
    if used + cost > month:
        return f'本月已用 {dollars(used)}，加上本次 {dollars(cost)} 超過每月上限 {dollars(month)}'
    if project is not None and own + cost > project:
        return f'本專案本月已用 {dollars(own)}，加上本次 {dollars(cost)} 超過專案每月上限 {dollars(project)}'


def refusal(workspace, cost, moment=None):
    """Why this cost must go to the user now, or None. Books nothing."""
    try:
        month = month_of(moment or now())
        return over(cost, limits(workspace), booked(month), booked(month, project_of(workspace)))
    except ValueError as error:
        return f'花費上限或紀錄無法使用：{error}'


def book(workspace, cost, note, moment=None):
    """Check and record in one locked step: (booking ID, None) or (None, why not)."""
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    moment = moment or now()
    with preauth.locked(path.with_name(f'.{path.name}.lock')):
        reason = refusal(workspace, cost, moment)
        if reason:
            return None, reason
        entry = dict(id=uuid.uuid4().hex, at=moment.isoformat(), cents=cost, project=project_of(workspace), note=note)
        try:
            old = path.read_text(encoding='utf-8')
        except FileNotFoundError:
            old = ''
        preauth.write_text_atomic(path, old + json.dumps(entry, ensure_ascii=False) + '\n')
    return entry['id'], None


def unbook(identifier):
    """Take back a booking whose question could not be saved."""
    path = ledger_path()
    with preauth.locked(path.with_name(f'.{path.name}.lock')):
        kept = [line for line in path.read_text(encoding='utf-8').splitlines(keepends=True)
                if f'"id": "{identifier}"' not in line]
        preauth.write_text_atomic(path, ''.join(kept))


def summary(moment=None):
    """This month and what is booked in it, for the board; `used_usd` is null when unreadable."""
    month = month_of(moment or now())
    try:
        return dict(month=month, used_usd=booked(month) / 100)
    except ValueError:
        return dict(month=month, used_usd=None)
