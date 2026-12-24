"""Limits on new spending that two advisors may approve, and what has been booked (#1047).

A limit is written in preauth.toml ([spend]) and confirmed by the user's save on the board, which
keeps its own copy here. The lower of the two applies, so editing the file can lower a limit and
never raise it. Both files are per host, whichever project or board asks."""
from contextlib import contextmanager
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_FLOOR
import json
import os
from pathlib import Path
import re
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
    return sum(entry['cents'] or 0 for entry in month_entries(month)
               if project in (None, entry['project']))


def entries():
    """Every booking, released ones too."""
    try:
        lines = ledger_path().read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return []
    found = []
    for number, line in enumerate(lines, 1):
        try:
            entry = json.loads(line)
            datetime.fromisoformat(entry['at']), entry['id'], entry['project']
            amount = entry['cents']  # None: a charge the user approved whose amount nobody gave
            if amount is not None and (type(amount) is not int or amount < 0):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise ValueError(f'{ledger_path()} line {number} cannot be read') from None
        found.append(entry)
    return found


def month_entries(month):
    return [entry for entry in entries() if 'released' not in entry
            and month_of(datetime.fromisoformat(entry['at'])) == month]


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


@contextmanager
def ledger_lock():
    path = ledger_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with preauth.locked(path.with_name(f'.{path.name}.lock')):
        yield


def rewrite(found):
    preauth.write_text_atomic(ledger_path(), ''.join(json.dumps(entry, ensure_ascii=False) + '\n' for entry in found))


def add(moment, amount, project, note, by, decision=None, option=None):
    """Append one booking; the caller holds the ledger lock."""
    entry = dict(id=uuid.uuid4().hex, at=moment.isoformat(), cents=amount, project=project, note=note,
                 by=by, decision=decision, option=option)
    rewrite([*entries(), entry])
    return entry['id']


def held(found, project, decision):
    """The bookings of one question that still count, oldest first."""
    return [entry for entry in found if entry['project'] == project
            and entry.get('decision') == decision and 'released' not in entry]


def book(workspace, cost, note, moment=None):
    """Check and record what the advisors approve in one locked step: (booking ID, None) or
    (None, why not)."""
    moment = moment or now()
    with ledger_lock():
        reason = refusal(workspace, cost, moment)
        if reason:
            return None, reason
        return add(moment, cost, project_of(workspace), note, 'advisors'), None


def tag(identifier, decision, option):
    """Name the question and option an advisor booking belongs to, once the question has its ID."""
    with ledger_lock():
        rewrite([dict(entry, decision=decision, option=option) if entry['id'] == identifier else entry for entry in entries()])


def unbook(identifier):
    """Take back a booking whose question could not be saved."""
    with ledger_lock():
        rewrite([entry for entry in entries() if entry['id'] != identifier])


def option_cost(data, letter):
    """(whether that option spends, the cents or None when unknown), from what the card stated."""
    costs = json.loads(data.get('option-costs', '{}'))
    if letter in costs:
        stated = costs[letter]
        return (True, None) if stated == 'unknown' else (cents(stated) > 0, cents(stated))
    # No costs stated: only the yes option is known to spend.
    return data.get('yes-option', '').split(' ', 1)[0] == letter, None


def spending_letter(kind, letter, data):
    """The option a yes spends on, or '': a yes naming none is the yes option's, unless several
    options spend and it could be any of them."""
    if kind == 'option':
        return letter
    paid = [key for key in json.loads(data.get('option-costs', '{}')) if option_cost(data, key)[0]]
    return data.get('yes-option', '').split(' ', 1)[0] if kind == 'yes' and len(paid) < 2 else ''


def book_user(record, *, force=False, moment=None):
    """Count a charge the user approved by answering the spend question in `record`, over the limits
    or not. A booking held for another option keeps counting, since that charge may have been made
    (release() takes it back when not). True when this call booked. `force`: the controller asked, naming the `option` when the answer
    cannot be read."""
    record = Path(record)
    text = record.read_text(encoding='utf-8')
    kind, letter, answer, data = preauth.chosen(text)
    if data.get('subject') != 'spend' or data.get('status') not in preauth.HUMAN_ANSWERED:
        return False
    letter = spending_letter(kind, letter, data)
    spends, amount = option_cost(data, letter) if letter else (False, None)
    if not spends:
        if force and (kind in ('ambiguous', 'unreadable') or kind == 'yes' and not letter):
            raise ValueError(preauth.ask_once_more(text))
        if force:
            raise ValueError(f'the answer「{answer}」 chooses nothing that spends')
        return False
    if problem := preauth.plain_choice_problem(text, letter):
        raise ValueError(problem)
    project, key = str(record.parent.parent.resolve()), record.stem
    moment = moment or now()
    with ledger_lock():
        found = entries()
        if any(entry.get('option') == letter for entry in held(found, project, key)):
            return False
        add(moment, amount, project, data.get('question', key), 'user', key, letter)
    return True


def release(record, reason, moment=None):
    """Stop counting one booking of a reopened question whose charge never happened: the advisors'
    one the user turned down, or one for an option the user has since left. The booking and the
    reason stay, in the ledger and in the decision record."""
    record, moment = Path(record), moment or now()
    if not reason.strip():
        raise ValueError('--reason is required')
    text = record.read_text(encoding='utf-8')
    kind, letter, _, data = preauth.chosen(text)
    if 'reopened-at' not in data:
        raise ValueError(f'{record.stem} was not reopened: only an overruled settlement can be released')
    # The option the latest answer keeps; before the new answer there is none.
    kept = '' if data.get('status') == 'pending' else (
        letter if kind == 'unreadable' else spending_letter(kind, letter, data))
    if kept and not option_cost(data, kept)[0]:
        kept = ''
    project = str(record.parent.parent.resolve())
    with ledger_lock():
        found = entries()
        bookings = held(found, project, record.stem)
        entry = next((entry for entry in bookings if entry.get('option') != kept), None)
        if not entry:
            if bookings and kept and preauth.plain_choice_problem(text, kept):
                raise ValueError(f'the latest answer of {record.stem} is unclear, so nothing is released: '
                                 'ask the user once more')
            raise ValueError(f'the user approved the charge of {record.stem} again' if bookings else
                             f'{record.stem} has no booking to release')
        entry['released'] = dict(at=moment.isoformat(), reason=' '.join(reason.split()))
        rewrite(found)
    amount = '金額不明' if entry['cents'] is None else dollars(entry['cents'])
    preauth.write_text_atomic(record, text.rstrip('\n') + f"\n\n## 花費釋放\n\n- {moment.isoformat()}："
                              f"{amount} 不計入本月；{entry['released']['reason']}\n")
    return entry['cents']


def summary(moment=None):
    """This month, what is booked in it and the approved charges of unknown amount, for the board;
    `used_usd` is null when the ledger cannot be read."""
    month = month_of(moment or now())
    try:
        found = month_entries(month)
    except ValueError:
        return dict(month=month, used_usd=None, unknown=[])
    return dict(month=month, used_usd=sum(entry['cents'] or 0 for entry in found) / 100,
                unknown=[entry['note'] for entry in found if entry['cents'] is None])
