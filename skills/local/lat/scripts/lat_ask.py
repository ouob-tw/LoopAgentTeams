"""LAT questions. The panel owns answers, including answers after an override."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import fcntl
import hashlib
import importlib
import json
import os
from pathlib import Path
import re
import select
import shlex
import sys
import subprocess
import tempfile
import unicodedata

import lat_ask_grants as grants
from lat_ask_grants import close_grant


@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_name(f'.{path.name}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def replace(path, text):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode='w') as tmp:
        tmp.write(text)
    os.replace(tmp.name, path)


def session(args):
    from lat_session import CLIENTS
    sid = os.environ.get(CLIENTS[args.client], '')
    if not re.fullmatch('[A-Za-z0-9_-]+', sid):
        raise ValueError('Set the current client session ID')
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    record = json.loads((state / f'lat2/sessions/{args.client}-{sid}.json').read_text())
    if record['status'] != 'active' or record['session_id'] != sid or record['version'] != 2:
        raise ValueError('Activate LAT 2 first')
    return Path(record['workspace']), sid, record.get('round', 1)


MARK = '⚠️ '
ALWAYS = '同意，以後這類都自動同意'  # added by the tool alone (lat_preauth_always)


def sections(card):
    """Split a card into its title, body, main text and details, enforcing the limits."""
    heading, _, body = card.partition('\n')
    title = heading.removeprefix('## ')
    body = body.strip('\n')
    if title == heading or not title.strip() or re.search(
            r'^(?:## |### 舊版 |答覆：|- \[[ xX]\] 送出)', body, re.M):
        raise ValueError('Start with ## <title> and omit panel headings and answer fields')
    parts = re.split(r'^【詳細資訊(結束)?】[ \t]*$', body, flags=re.M)
    main, details = body, ''
    if len(parts) > 1:
        if len(parts) != 5 or parts[1] or not parts[3] or not parts[2].strip():
            raise ValueError('Use one 【詳細資訊】 and 【詳細資訊結束】 pair with nonempty details')
        main = '\n\n'.join(filter(None, (parts[0].rstrip('\n'), parts[4].lstrip('\n'))))
        details = parts[2].strip('\n')
    # The tool's own lines do not count: the reasons, and the standing option with its explanation.
    written, noted = (re.sub(rf'^(?:- )?{MARK}.*\n?|^- [A-Z]\. {ALWAYS}(?:\n[^\S\n]+\S.*)*\n?', '', part, flags=re.M)
                      for part in (main, details))
    if len(title) > 40 or len(written) > 800 or len(noted) > 1500:
        raise ValueError(f'title {len(title)}/40, body {len(written)}/800, details {len(noted)}/1500')
    return title, body, main, details


# The board's selector reads options only from this part of the card (herdr-panel/questions.py).
# [^\S\n] is any whitespace but a line break, as the panel's \s within a line (e.g. a full-width space).
SINGLE = r'^(?:- )?([A-Z])\.[^\S\n]+(\S.*)$'
MULTI = r'^- \[[ xX]\][^\S\n]+(\S.*)$'
RECOMMENDATION = r'(?:\A|\n[ \t]*\n)(?=➡)'
VISUALS = r'(?:^【示意】.*\n*)+\Z'
DONE = '已完成'
BARE_HELP_STATUS = {DONE, '完成', '好了', '已處理', '繼續', '已確認', '確認',
                    'done', 'ok', 'finished', 'completed'}
RECOMMENDATION_SUFFIX = re.compile(r'(?:[^\S\n]*(?:（建議）|\(建議\)))+\Z')
CHOICE_HELP = ('Write a multiple-choice card: single choice as "- A. <option>" lines (at least two), '
               'or multiple choice as "- [ ] <option>" lines, never both. ')
HELP_OPTIONS = ('A help card needs at least two outcome options, for example '
                '"- A. 測試過沒問題" and "- B. 測試過有問題（請寫哪裡）". '
                'For a plain one-action card with no options, pass --action-only. '
                'If the user must type a value, pass --free-text and omit the options.')


def regions(card):
    """Title, the selectable text, the ➡️ recommendation, details and trailing 【示意】 links."""
    title, _, main, details = sections(card)
    visuals = re.search(VISUALS, main, re.M)
    if visuals:
        main, visuals = main[:visuals.start()].rstrip('\n'), visuals[0].strip('\n')
    marker = re.search(RECOMMENDATION, main)
    recommendation = main[marker.end():].strip('\n') if marker else ''
    selectable = main[:marker.start()].rstrip('\n') if marker else main
    return title, selectable, recommendation, details, visuals or ''


def assemble(title, body, recommendation, details, visuals):
    """Put the parts `regions` took apart back into one card."""
    card = '\n\n'.join(filter(None, [
        f'## {title}\n' + body.strip('\n'), recommendation,
        details and f'【詳細資訊】\n{details}\n【詳細資訊結束】', visuals]))
    sections(card)
    return card


def found(selectable):
    return re.findall(SINGLE, selectable, re.M), re.findall(MULTI, selectable, re.M)


def parse(card):
    title, body, _, _ = sections(card)
    return title, body, dict(found(regions(card)[1])[0])


def listed_options(card):
    """The decision record's options line: letters, a multiple-choice list or free text."""
    single, multi = found(regions(card)[1])
    if single:
        return ' / '.join(f'{key} {label}' for key, label in dict(single).items())
    return '多選：' + ' / '.join(multi) if multi else '自由作答'


def help_card(card, action_only=False, free_text=False):
    """Validate help outcomes and handle explicit completion or typed input."""
    title, selectable, recommendation, details, visuals = regions(card)
    single, multi = found(selectable)
    if not single and not multi:
        if free_text:
            return card
        if not action_only:
            raise ValueError(HELP_OPTIONS)
        fixed = selectable.rstrip('\n') + f'\n\n- A. {DONE}'
        return assemble(title, fixed, recommendation, details, visuals)
    if action_only:
        raise ValueError('--action-only applies to a help card with no options; use outcome options instead')
    if single and multi:
        raise ValueError(CHOICE_HELP + 'This help card mixes single and multiple-choice options.')
    options = [label for _, label in single] or multi
    if len(options) < 2:
        raise ValueError(HELP_OPTIONS)
    if single and len(dict(single)) != len(single):
        raise ValueError(CHOICE_HELP + 'Give each option its own letter.')
    if any(RECOMMENDATION_SUFFIX.sub('', label.strip()).strip().casefold() in BARE_HELP_STATUS
           for label in options):
        raise ValueError(HELP_OPTIONS + ' Bare status labels cannot be options when the card lists its own outcomes.')
    return card


def choices(card, category, free_text, action_only=False):
    """Make a new card a choice question the board can answer."""
    if category == 'help':
        return help_card(card, action_only, free_text)
    if action_only:
        raise ValueError('--action-only is only valid with --category help')
    single, multi = found(regions(card)[1])
    if single and multi:
        raise ValueError(CHOICE_HELP + 'This card mixes "- A." and "- [ ]" items.')
    if not single and not multi:
        if free_text:
            return card
        raise ValueError(CHOICE_HELP + 'This card has no options before its ➡️ paragraph. Only a question '
                         'that needs typed input, such as an account name, may pass --free-text.')
    keys = [key for key, _ in single]
    if len(set(keys)) != len(keys):
        raise ValueError(CHOICE_HELP + 'Give each option its own letter.')
    if single and len(single) < 2:
        raise ValueError(CHOICE_HELP + 'This card has only one single-choice option.')
    return card


def fields(text):
    return dict(re.findall(r'^- ([\w -]+): (.+)$', text.split('\n## ', 1)[0], re.M))


def voting(data):
    """Whether a background vote still decides who answers this question (#975)."""
    return data.get('status') == 'pending' and data.get('advisor') == 'voting'


def set_advisor(path, old, new):
    with locked(path):
        text = path.read_text()
        if fields(text).get('advisor') != old or fields(text).get('status') != 'pending':
            return False
        replace(path, text.replace(f'- advisor: {old}\n', f'- advisor: {new}\n', 1))
        return True


def shared(workspace):
    if (workspace / '.git').is_file():
        # Older Git echoes unknown rev-parse options into stdout, including --path-format.
        common = subprocess.check_output(['git', '-C', str(workspace), 'rev-parse', '--git-common-dir'],
                                         text=True, timeout=10)
        return (workspace / common.strip()).resolve().parent / '.lat'
    return workspace / '.lat'


def decision(workspace, identifier):
    if not re.fullmatch(r'[A-Za-z0-9][\w.-]*', identifier):
        raise ValueError('Invalid decision ID')
    return shared(workspace) / 'decisions' / f'{identifier}.md'


def answered(workspace, sid, identifier):
    path = decision(workspace, identifier)
    if not path.exists():
        return False
    text = path.read_text()
    data = fields(text)
    return (data.get('session') == sid and data.get('status') in ('answered', 'approved')
            and f"\n## 答覆（{data.get('version')}，" in text and '\n- 答覆：' in text)


def records(workspace, sid):
    for path in (shared(workspace) / 'decisions').glob('*.md'):
        data = fields(path.read_text())
        if data.get('session') == sid:
            yield path.stem, data


def pending(workspace, sid):
    return [key for key, data in records(workspace, sid) if data.get('status') == 'pending']


def controller(sid, fallback=None):
    """The HCOM name and session ID of the controller that owns this session, whoever runs the
    command (#946).

    An executor's ledger command can raise a question; it still belongs on the controller's panel,
    and after a handover on the successor's."""
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'lat2/sessions'
    name, owner, seen = None, sid, set()
    while re.fullmatch('[A-Za-z0-9_-]+', sid or '') and sid not in seen:
        seen.add(sid)
        record = next((r for path in sorted(state.glob(f'*-{sid}.json')) if (r := _record(path, sid))), None)
        if not record:
            break
        name, owner = record['agent'], sid
        sid = record.get('successor_session') if record.get('status') == 'inactive' else None
    return name or fallback or os.environ.get('HCOM_INSTANCE_NAME') or owner, owner


def _record(path, sid):
    try:
        record = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if isinstance(record, dict) and record.get('session_id') == sid and record.get('agent'):
        return record


def owns(sid, data):
    """Whether this session asked the question or took it over."""
    asker = data.get('session', '')
    return asker == sid or controller(asker)[1] == sid


def panel_module(name='questions'):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
    return importlib.import_module(name)


def panels(workspace):
    return [path for path in sorted((shared(workspace) / 'questions').glob('*.md'))
            if not path.stem.endswith('-archive')]


def open_questions(workspace, sid):
    """{ID: fields} of the pending questions this session answers for, those it took over included.
    `submitted` is set when the user's answer waits to be recorded."""
    found = {}
    for path in (shared(workspace) / 'decisions').glob('*.md'):
        data = fields(path.read_text())
        if data.get('status') == 'pending' and owns(sid, data):
            found[path.stem] = data
    if found:
        questions = panel_module()
        for path in panels(workspace):
            for section in questions.parse_questions(path.read_text()):
                if section['id'] in found and questions._submitted(section):
                    found[section['id']]['submitted'] = path
    return dict(sorted(found.items(), key=lambda item: item[1].get('asked-at', '')))


def with_user(workspace, sid):
    """The open questions that wait for the user: no vote running and no answer sent."""
    return {key: data for key, data in open_questions(workspace, sid).items()
            if not voting(data) and 'submitted' not in data}


def withdraw(workspace, sid, key, reason, source, *, force=False):
    path = decision(workspace, key)
    data = fields(path.read_text()) if path.exists() else {}
    if not owns(sid, data):
        raise ValueError(f'{key} is not a question of this session')
    listed = [panel for panel in panels(workspace) if f'\n{key} · r' in panel.read_text()]
    # Without a panel section, its own panel's lock still keeps a concurrent publication out.
    listed = listed or [shared(workspace) / 'questions' / f'{panel_name(sid)}.md']
    typed = panel_module().withdraw_question(listed, path, reason, source, voting=force)
    if typed:
        print(f'{key}: the user had typed this without sending it. It is no answer; it is kept in the archived '
              f'card: {typed}', file=sys.stderr)
    for panel in listed:
        panel_module('bindings').refresh_status_display(panel)
    return data


def replaceable(workspace, data):
    """Whether `--replaces` reaches the row this question blocks: only the current ledger of the
    session that asked, not one of an earlier controller or round."""
    import lat_ledger
    asker, number = data.get('session'), data.get('blocked-round')
    return not number or controller(asker)[1] == asker and lat_ledger.current(workspace, asker) == row_ledger(workspace, data)


def row_ledger(workspace, data):
    return workspace / '.lat/v2/ledgers' / f"{data['session']}-r{data['blocked-round']}.json"


def row_remedy(workspace, key, data):
    """How work blocked by a withdrawn question goes on."""
    row = data['blocked-row']
    if replaceable(workspace, data):
        return f'ask its replacement with ask --row {row} --replaces {key}, or cancel the row'
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve().with_name('lat.py')),
                          'ledger', 'cancel', row, '--ledger', str(row_ledger(workspace, data)),
                          '--reason', f'{key} was withdrawn'])
    return (f'row {row} is in an earlier ledger, which a replacement question cannot reach. Cancel it there with '
            f'`{command}`, then add the work again in the current ledger')


def withdraw_all(workspace, sid, reason):
    """End a session's questions with its reason, or change nothing when an answer waits to be recorded.
    Yields each question once it is withdrawn, so a later failure does not hide the earlier ones."""
    waiting = open_questions(workspace, sid)
    if sent := [key for key, data in waiting.items() if 'submitted' in data]:
        raise ValueError(f"The user already answered {', '.join(sent)}. Record the answer first "
                         '(references/questions.md); nothing was changed')
    listed = ''.join(panel.read_text() for panel in panels(workspace))
    half_done = {path.stem: data for path in (shared(workspace) / 'decisions').glob('*.md')
                 if f'\n{path.stem} · r' in listed and (data := fields(path.read_text())).get('status') == 'withdrawn'
                 and owns(sid, data)}
    for key, data in {**half_done, **waiting}.items():
        withdraw(workspace, sid, key, reason, f'session deactivate --force-unfinished, session {sid}', force=True)
        yield key, data


def hand_over(workspace, sid, successor):
    """Put the waiting questions on the successor's panel, so they stay on the board."""
    asked = {key: datetime.fromisoformat(data['asked-at']) if 'asked-at' in data else None
             for key, data in with_user(workspace, sid).items()}
    target = shared(workspace) / 'questions' / f'{panel_name(successor)}.md'
    for panel in panels(workspace) if asked else []:
        if panel_module().move_waiting_questions(panel, target, asked):
            for changed in (panel, target):
                panel_module('bindings').refresh_status_display(changed)


def panel_name(sid, owner=None):
    name = re.sub('[^A-Za-z0-9_-]+', '-', controller(sid, owner)[0]).strip('-_').lower()
    if not name:
        raise ValueError('HCOM name has no safe filename characters')
    return name


def on_panel(workspace, sid, key, owner=None):
    """Whether the controller's own panel lists this question."""
    path = shared(workspace) / 'questions' / f'{panel_name(sid, owner)}.md'
    return path.exists() and f'\n{key} · r' in path.read_text()


def journal_ask(workspace, panel, key, before, after):
    """Record when the question was asked: the board shows it and places the card by it. That is when its record
    was made, also for a card that waited for its vote or whose first publication failed."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
    try:
        import questions
        path = decision(workspace, key)
        asked = fields(path.read_text()).get('asked-at') if path.exists() else None
        questions._append_journal(
            questions.panel_journal_path(panel), before, after, kind='upsert', panel_write=False,
            details=dict(upsert_question=key, revision=1, questions_path=questions._question_key(panel)),
            now=datetime.fromisoformat(asked) if asked else None)
    except (ImportError, OSError, ValueError) as error:
        print(f'{key} is listed without its time: {error}', file=sys.stderr)


def publish(workspace, sid, key, title, body, owner=None):
    panel = shared(workspace) / 'questions' / f'{panel_name(sid, owner)}.md'
    section = f'## {title}\n{key} · r1 · 待答\n\n'
    if body:
        section += body + '\n\n'
    with locked(panel):
        old = panel.read_text() if panel.exists() else ''
        if f'\n{key} · r1 · ' not in old:
            new = (old.rstrip('\n') + '\n\n' if old else '') + section + '答覆：\n\n- [ ] 送出\n'
            journal_ask(workspace, panel, key, old, new)
            replace(panel, new)


def chinese_reasons(args, reasons, cannot_fix):
    """The controller's one Traditional Chinese line for each reason, in the reasons' order. The
    user reads the card; `--reason-set` ties the numbers to the reasons they were written for."""
    import lat_preauth
    originals = [*reasons, *([' '.join(cannot_fix.split())] if reasons and cannot_fix else [])]
    if not originals:
        return []
    keys = [key for reason in originals for key in lat_preauth.reason_keys(reason)]
    seen = hashlib.sha256(json.dumps(sorted(keys), ensure_ascii=False).encode()).hexdigest()[:12]
    given = {}
    for item in args.reason_zh or []:
        number, _, text = item.partition('=')
        if re.search(r'[\u4e00-\u9fff]', text) and '<中文>' not in text and number.isdigit():
            given[int(number)] = ' '.join(text.split())
    # The user sees the Chinese line, so a hotfix's line says 急修 and which commit.
    for number, reason in enumerate(originals, 1):
        found = re.match(r'release: hotfix \(急修\) ([0-9a-f]{12})', reason)
        if found and number in given and not ('急修' in given[number] and found[1] in given[number]):
            del given[number]
    if args.reason_set == seen and set(given) == set(range(1, len(originals) + 1)):
        return [given[number] for number in sorted(given)]
    kept, words = [], iter(sys.argv[1:])
    for word in words:
        if word in ('--reason-zh', '--reason-set'):
            next(words, None)
        elif not word.startswith(('--reason-zh=', '--reason-set=')):
            kept.append(word)
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).with_name('lat.py')), *kept,
                          '--reason-set', seen, *(part for number in range(1, len(originals) + 1)
                                                  for part in ('--reason-zh', f'{number}=<中文>'))])
    changed = 'The reasons changed since that command was printed. ' if args.reason_set not in (None, seen) else ''
    listed = '\n'.join(f'{number}. {reason}' if number <= len(reasons) else f'{number}. --cannot-fix: {reason}'
                       for number, reason in enumerate(originals, 1))
    if any(x.startswith('release: hotfix') for x in originals):
        changed += 'The line for a hotfix must say 急修 and name the commit. '
    raise ValueError(f'{changed}The user reads Traditional Chinese: give one plain Chinese line for every reason '
                     f'with --reason-zh.\n{listed}\nRun with the same card on stdin, each <中文> replaced: `{command}`')


def with_open_reasons(card, reasons, cannot_fix, chinese):
    """The card with what the check holds against the action, above its options, so the user's
    yes is to all of it, and the tool's own wording in the details block. Neither counts against the
    card's length limit."""
    if not reasons:
        return card
    originals = [*reasons, *([' '.join(cannot_fix.split())] if cannot_fix else [])]
    head = ('目前要你確認與沒通過的項目' if any(x.startswith('release: ') for x in originals)
            else '目前沒通過的檢查')
    lines = [f'{MARK}{head}（選同意就是明知這些仍要執行；原文在詳細資訊）：',
             *(f'- {MARK}{x}' for x in chinese[:len(reasons)])]
    if cannot_fix:
        lines.append(f'- {MARK}主控回報 Agent 無法自行修正：{chinese[-1]}')
    # Only the text the user selects from: an "A." line inside the collapsed details is not an option.
    hidden = re.sub(r'(?s)【詳細資訊】.*?【詳細資訊結束】', lambda m: re.sub(r'[^\n]', ' ', m[0]), card)
    option = re.search(SINGLE, hidden, re.M)
    at = option.start() if option else len(card)
    result = card[:at].rstrip('\n') + '\n\n' + '\n'.join(lines) + '\n\n' + card[at:]
    original = '\n'.join(f'- {MARK}原文 {number}：{reason}' for number, reason in enumerate(originals, 1))
    if '【詳細資訊結束】' in result:
        result = result.replace('【詳細資訊結束】', original + '\n【詳細資訊結束】', 1)
    else:
        result = result.rstrip('\n') + f'\n\n【詳細資訊】\n{original}\n【詳細資訊結束】'
    parse(result)
    return result


def with_reasons(card, votes):
    # Preserve full ballots in the decision. Keep even a full-size main section intact.
    reasons = '\n\n'.join(f'{tool}：{reason[:240]}' for tool, _, _, reason in votes)
    if not reasons:
        return card
    try:
        parse(card.rstrip('\n') + '\n\n' + reasons)
        return card.rstrip('\n') + '\n\n' + reasons
    except ValueError:
        start, _, tail = card.partition('【詳細資訊】')
        details, _, after = tail.partition('【詳細資訊結束】')
        kept = '\n'.join(x for x in details.splitlines() if x.startswith(f'- {MARK}'))
        details = '\n'.join(x for x in details.splitlines() if not x.startswith(f'- {MARK}')).strip('\n')
        room = 1500 - len(reasons) - 2
        if len(details) > room:
            details = details[:room - 12] + '…（原文見決策紀錄）'
        content = '\n\n'.join(filter(None, (details, reasons, kept)))
        result = start.rstrip('\n') + '\n\n【詳細資訊】\n' + content + '\n【詳細資訊結束】' + after
        parse(result)
        return result


def needs_block(workspace, sid, row, key=None, replaces=None, share=False):
    """Whether this question has to block the row. One that shares the row leaves another question's block in
    place: `ledger unblock` also waits for every pending question whose record names the row."""
    if row is None:
        return False
    import lat_ledger
    path = lat_ledger.current(workspace, sid)
    items = lat_ledger.read(path)['items'] if path else []
    if not 1 <= row <= len(items):
        raise ValueError('Choose an existing ledger row')
    item = items[row - 1]
    cause = item.get('blocks', {}).get(str(row), {}).get('decision')
    if replaces and (item['status'] != 'blocked' or cause not in (replaces, key)):
        raise ValueError(f'Row {row} is not blocked by {replaces}')
    if item['status'] == 'blocked':
        if key and cause == key and not share:  # A shared block is decided again under the ledger lock.
            return False
        if replaces and cause == replaces:
            return True
        if item.get('blocks') and str(row) not in item['blocks']:
            return True  # Only another row's question holds it, and releasing that one must not free this row.
        if share:
            return True
        raise ValueError('Resolve the existing block on this row before asking again; '
                         'if its question was withdrawn, ask again with --row N --replaces ID')
    return item['status'] not in ('done', 'cancelled')


def finish_pending(workspace, sid, key, title, body, row, owner=None, replaces=None, share=False):
    try:
        if row is not None:
            import lat_ledger
            lat_ledger.block_question(workspace, sid, row, key, *([replaces] if replaces else []),
                                      **(dict(share=True) if share else {}))
        publish(workspace, sid, key, title, body, owner)
    except (OSError, ValueError) as error:
        raise ValueError(f'{key} pending. Stop dependent work and retry ask --publish {key}: {error}') from error


def save(workspace, sid, card, blocked, status='pending', advisor='needs-human',
         extra='', history='', row=None, round_number=None, free_text=False, owner=None,
         replaces=None, action_only=False):
    # Every path that creates a question obeys the choice rules, not only the ask command (#946).
    kind = 'help' if re.search(r'^- kind: help$', extra, re.M) else None
    if action_only:
        if kind != 'help' or found(regions(card)[1]) != ([('A', DONE)], []):
            raise ValueError('An action-only help card must have the generated done option.')
    else:
        choices(card, kind, free_text)
    title, body, _ = parse(card)
    listed = listed_options(card)
    block_row = needs_block(workspace, sid, row, replaces=replaces)
    if block_row:
        extra += f'- blocked-round: {round_number}\n- blocked-row: {row}\n'
        if replaces:
            extra += f'- replaces: {replaces}\n'
    directory = shared(workspace) / 'decisions'
    directory.mkdir(parents=True, exist_ok=True)
    number = max((int(p.stem[1:]) for p in directory.glob('D*.md') if p.stem[1:].isdecimal()), default=0)
    while True:
        number += 1
        key = f'D{number}'
        path = decision(workspace, key)
        text = (f'# {key} {title}\n\n- status: {status}\n- advisor: {advisor}\n- session: {sid}\n'
                f'- version: r1\n- asked-at: {grants.now().isoformat()}\n- question: {title}\n- options: {listed}\n'
                f'- authority gap: 需使用者決定\n- blocked work: {blocked}\n{extra}'
                f'\n## Card\n\n    {json.dumps(card, ensure_ascii=False)}\n{history}')
        try:
            with tempfile.NamedTemporaryFile(dir=directory, mode='w') as tmp:
                tmp.write(text)
                tmp.flush()
                if re.search(r'^- action: ', extra, re.M):
                    import lat_preauth
                    block, warning = lat_preauth.recheck(Path(tmp.name), workspace, sid, False)
                    if block:
                        raise ValueError(block)
                    if warning:
                        print(warning, file=sys.stderr)
                os.link(tmp.name, path)
            break
        except FileExistsError:
            continue
    if status == 'pending':
        finish_pending(workspace, sid, key, title, body, row if block_row else None, owner, replaces)
    return key


# Advisors answer these in the user's place. The user sees the settlement and can overrule it.
ON_BEHALF = ('spec-confirmation', 'ticket-confirmation', 'requirement')


def ballots(votes, choice):
    """'參謀 2:1 定案' and each advisor's last vote with its reason."""
    cast = [vote for _, _, vote, _ in votes if vote is not None]
    verdict = f'參謀 {cast.count(choice)}:{len(cast) - cast.count(choice)} 定案'
    stances = ['沒有有效票' if vote is None else '投給使用者決定' if vote == 'human' else f'投 {vote}'
               for _, _, vote, _ in votes]
    return verdict, [(f'{tool}（{stance}）', model, vote, reason)
                     for (tool, model, vote, reason), stance in zip(votes, stances)]


def title_of(card):
    return parse(card)[0]


def show_settlement(workspace, sid, key, card, choice, votes, cost=None, restore=None):
    """List the settlement among the controller's answered questions on the board.

    It goes to the panel's archive, which holds only settled sections. A reopened question is
    published on the panel itself, and the board takes that one over the archived one."""
    verdict, opinions = ballots(votes, choice)
    title, body, options = parse(card)
    # Before the options: the board drops text it finds between them and the ➡️ paragraph.
    reasons = '\n\n'.join(f'{who}：{reason}' for who, _, _, reason in opinions)
    label = options[choice].removesuffix('（建議）').rstrip()
    panel = shared(workspace) / 'questions' / f'{panel_name(sid)}.md'
    archive = panel.with_name(f'{panel.stem}-archive.md')
    spent = (f'花費 {cost}。' if cost else '') + (f'還原方法：{restore}。' if restore else '')
    section = (f'## {title}\n{key} · r1 · 已記錄 · {grants.now().isoformat(timespec="seconds")}\n\n'
               f'**{verdict}**，{spent}不是你的答覆。要推翻就告訴主控 {key} 改成什麼。\n\n{reasons}\n\n{body}\n\n'
               f'答覆：\n\n{verdict}：{choice}. {label}\n\n- [x] 送出\n')
    # The panel moves its own sections to the archive under the panel's lock.
    with locked(panel):
        old = archive.read_text() if archive.exists() else ''
        replace(archive, (old.rstrip('\n') + '\n\n' if old else '') + section)


STAGES = {'impl': '實作', 'spec-review': '規格審查', 'qa': 'QA', 'qa-draft': 'QA 草稿'}
ESCALATION = r'第 (\d+) 列審查三輪仍有問題'


def escalation_card(row_id, ticket, stage, finding):
    """A fixed choice card: one plain sentence on where it is stuck, the findings as details."""
    work = f'{ticket} 的{STAGES.get(stage, stage)}'
    # Reviewer text is raw: a line the panel reads as structure is indented so it stays text.
    finding = re.sub(r'^(?=#|答覆：|- \[[ xX]\] 送出|【)', ' ', finding.strip(), flags=re.M)
    finding = finding or '（審查沒有附上說明）'
    if len(finding) > 1400:
        finding = finding[:1380] + '…（全文見帳本）'
    return (f'## 第 {row_id} 列審查三輪仍有問題，接下來怎麼處理？\n'
            f'{work}連審三輪都還有會影響使用的問題，這列和依賴它的工作先停住。\n\n'
            '- A. 再修一輪\n- B. 接受目前結果，問題記成後續票\n- C. 放棄這一列\n\n'
            '➡️ 建議 A：問題還在，先再修一輪。\n\n'
            f'【詳細資訊】\n{work}，最後一輪審查發現：\n{finding}\n【詳細資訊結束】')


def escalate(workspace, sid, row, finding, owner=None):
    card = escalation_card(row['id'], row['ticket'], row['stage'], finding)
    return save(workspace, sid, card, str(row['id']), owner=owner)


def upgrade_escalation(path, card):
    """Turn a pre-#946 escalation card (no options) into the choice card before republishing it."""
    title, _, body = card.partition('\n')
    match = re.match('## ' + ESCALATION, title)
    if not match or listed_options(card) != '自由作答':
        return card
    head, _, finding = body.strip('\n').partition('\n')
    ticket, _, stage = head.partition(' ')
    new = escalation_card(match[1], ticket, stage, finding)
    old = f'\n## Card\n\n    {json.dumps(card, ensure_ascii=False)}\n'
    with locked(path):
        text = path.read_text()
        if fields(text).get('status') != 'pending' or old not in text:
            raise ValueError('The question changed while republishing; check its status and retry')
        text = text.replace('- options: 自由作答\n', f'- options: {listed_options(new)}\n', 1)
        replace(path, text.replace(old, f'\n## Card\n\n    {json.dumps(new, ensure_ascii=False)}\n', 1))
    return new


def sent(workspace, sid, identifier):
    roots = {workspace / '.lat', shared(workspace)}
    return any(f'\n{identifier} · r' in path.read_text() for root in roots
               for pattern in ('questions/*.md', 'questions-*.md') for path in root.glob(pattern))


SETTLED = ('advisor-resolved', 'proxy-confirmed', 'assumed', 'prototype-decided')


def summary(workspace, sid, started_at):
    from lat_preauth import parse_time
    since = parse_time(started_at)
    count = 0
    for _, data in records(workspace, sid):
        if data.get('status') in SETTLED and 'choice' in data:
            asked = parse_time(data.get('asked-at', ''))
            if since is None or (asked is not None and asked >= since):
                count += 1
    return f'本輪有 {count} 筆參謀定案，詳見看板「回顧」分頁。'


def associated_row(data, number):
    if data.get('blocked-round') == str(number):
        return int(data['blocked-row'])


def reopen(workspace, sid, key, number, asked=None, *, client=None):
    path = decision(workspace, key)
    with locked(path):
        text = path.read_text()
        data = fields(text)
        if data.get('session') != sid or data.get('status') not in SETTLED:
            raise ValueError('Reopen an advisor settlement in this session')
        card = json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        title, body, _ = parse(card)
        row = associated_row(data, number)
        share = 'label-card' in data
        block_row = needs_block(workspace, sid, row, key, share=share)
        # A sweep finishes the publication when this process stops before the card is on the panel.
        updated = re.sub(r'^- status: .*\n- advisor: .*', '- status: pending\n- advisor: publishing',
                         text, count=1, flags=re.M)
        # A yes given before this reopening no longer releases the question (lat_preauth.user_objection).
        updated = re.sub(r'^- reopened-at: .*\n', '', updated, count=1, flags=re.M)
        updated = updated.replace('\n- question: ', f'\n- reopened-at: {grants.now().isoformat()}\n- question: ', 1)
        if asked and 'settled-by' in data:  # `ask --reopen`: the user overruled the settlement.
            updated = updated.replace('\n- question: ', f'\n- overturned-at: {asked.isoformat()}\n- question: ', 1)
        if asked:  # The user is asked only now. A failed delivery keeps the time of the reply that asked.
            updated = re.sub(r'^- asked-at: .*', f'- asked-at: {asked.isoformat()}', updated, count=1, flags=re.M)
        if client:
            from lat_session import announcement, session_path, write
            session_file = session_path(client, sid)
            record = json.loads(session_file.read_text())
            announced = record.get('announced', {})
            if announced.get(key) == data.get('version') and key in announced:
                # Bind a legacy revision-only entry to the old opening before making a new one.
                announced[key] = announcement(data)
                write(session_file, record)
        replace(path, updated)
    # Answer writers lock the panel before the decision. Never invert that order.
    finish_pending(workspace, sid, key, title, body, row if block_row else None, share=share)
    set_advisor(path, 'publishing', 'needs-human')


def broken_settings():
    """Whether the global file cannot be parsed, so the user's own `must_ask` list is unknown."""
    import lat_preauth
    path = lat_preauth.global_path()
    return path.exists() and not lat_preauth.parses(path.read_text(errors='replace'))


def subjects():
    import tomllib
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'lat/preauth.toml'
    try:
        rules = tomllib.loads(config.read_text()).get('advisor', {}).get('must_ask', [])
    except (FileNotFoundError, tomllib.TOMLDecodeError):
        rules = []  # A file that cannot be read sends every question to the user (submit).
    if not isinstance(rules, list) or not all(isinstance(rule, str) and line(rule) != 'none' for rule in rules):
        raise ValueError('Repair global advisor.must_ask before requesting votes')
    return list(dict.fromkeys(['spend', 'delete-user-data', 'account-quota', 'publish', 'launch-experience',
                               *rules]))


# A new subscription, plan or payment method is the user's whatever the amount (#1047).
NEW_PAYMENT = (r'訂閱|信用卡|綁卡|付款方式|綁定付款|升級[^。？?\n]{0,12}(?:方案|版)|月費|年費|續約|自動扣款|'
               r'\bsubscri|\bpayment method|\bupgrade\b|\brecurring\b')


def keyword_backstop(category, card, rules, money=True, paid=False, deletion=True):
    """`money`: False for a declared new cost, which the limits and the advisors judge. `paid`: the
    card declares account quota, so quota already paid for is no new charge. `deletion`: False for a
    declared deletion, which lat_deletion checked."""
    text = unicodedata.normalize('NFKC', f'{category}\n{card}').casefold()
    if any(unicodedata.normalize('NFKC', rule).casefold() in text for rule in [*rules, 'must-ask']):
        return True
    # A named UI surface alone does not authorize a transaction. Still inspect its options.
    spending = re.sub(r'(?:付款|支付|購買|付費|訂閱|收費|月費|年費|費用)(?:頁面?|畫面|按鈕|欄位|表單|介面|日期|時間|格式|標籤|圖示|文案|紀錄|狀態|金額欄)|'
                      r'\b(?:payment|purchase|pay|subscription|billing|fees?) (?:page|screen|button|field|form|interface|date|time|format|label|icon|history|status)\b',
                      ' ', text, flags=re.ASCII)
    # Buyer labels describe the sender, not a purchase. Keep 購買 and other payment verbs.
    spending = re.sub(r'(?<![購添加])買家(?:名稱|姓名|暱稱|頭像|訊息|留言|評價|id)', ' ', spending)
    if paid:
        spending = re.sub(r'已(?:經)?付費', ' ', spending)
    # Amounts and recurring charges can imply spending without a purchase verb.
    if money and re.search(r'買|採購|付費|付款|花錢|支付|付錢|續費|扣款|刷卡|添購|加購|訂購|儲值|加值|訂閱|收費|月費|年費|續約|計費|'
                 r'(?:[$¥€£]|\b(?:ntd|twd|usd|eur|gbp))\s*\d|'
                 r'\d\s*(?:元(?!件|素)|塊錢|美元|台幣|美金|dollars?\b|usd\b|twd\b)|'
                 r'\b(?:buy|purchase|pay|paid|payment|upgrade to premium|subscribe|fees?|charged|recurring charges?)\b',
                 spending, re.ASCII):
        return True
    if not deletion:
        return False
    # Ignore only complete UI-only objects. A following data target must still trigger review.
    # Only fixed modifiers: a free one could name stored data, as in 移除用戶上傳的圖示.
    widget = r'(?:確認框|對話框|彈窗|提示框|按鈕|確認文字|提示文字)'
    actions = re.sub(rf'移除(?:(?:中斷|舊|多餘|重複)的)?{widget}(?:[與和及](?:只給它用的)?{widget})?(?=[。！？!?；;\n]|$)',
                     ' ', text)
    # A temporary build artifact is not a retained file. Other data terms still count.
    def retained(part):
        return re.sub(r'(?:暫存|快取|建置產物)(?:檔案?|資料夾?)', ' ', part)

    def stored(part):
        return re.search(r'使用者|用戶|客戶|個人|帳戶|帳號|資料|數據|紀錄|記錄|歷史|交易|訂單|帳單|'
                         r'照片|相片|檔案|文件|備份|訊息|郵件|對話|筆記|聯絡人|通訊錄|'
                         r'\b(?:users?|customers?|personal|accounts?|data|records?|transactions?|history|'
                         r'orders?|photos?|documents?|backups?|messages?|emails?|contacts?|saved files?)\b',
                         retained(part), re.ASCII)
    # Erasing verbs: the data owner and the action can be in different sections of a card.
    if re.search(r'刪|清除|清空|清掉|抹除|銷毀|永久清理|'
                 r'\b(?:delet\w*|eras\w*|purge\w*|wip(?:e|es|ed|ing)|destroy\w*|truncate|drop (?:table|database))\b',
                 actions, re.ASCII) and stored(text):
        return True
    # 移除 / remove / clear also take code (a gate, a trigger), so the data must be in the same
    # clause. Before the verb only up to a colon, as in "user decision D-65: remove it".
    # A clause ending in a colon introduces a list, so the list lines belong to it.
    clauses = re.split(r'[。！？!?；;\n()（）]|\.(?=\s)', actions)
    for number, clause in enumerate(clauses):
        for verb in re.finditer(r'移除|\b(?:remov(?:e|es|ed|ing)|clear(?:s|ed|ing)?)\b', clause, re.ASCII):
            before = re.split(r'[:：]', clause[:verb.start()])[-1]
            after = clause[verb.end():]
            if after.rstrip().endswith((':', '：')):
                for line in clauses[number + 1:]:
                    if not line.strip():
                        break
                    after += '\n' + line
            if stored(before) or stored(after):
                return True
    # An option acts on what the card's heading names, as in "## User data cleanup / A. Remove it".
    # An option whose object is only a pronoun can point anywhere in the card.
    headings = '\n'.join(re.findall(r'(?m)^\s*#.*', text))
    weak = r'移除|\b(?:remov(?:e|es|ed|ing)|clear(?:s|ed|ing)?)\b'
    pronoun = r'(?:\s*(?:it|them|these|those|this|that|all|everything|它們?|這些|那些|這個|那個|全部|所有|以上|上述))?\s*[。.!！]?\s*$'
    for line in re.findall(r'(?m)^\s*(?:[-*]\s*)?(?:[a-z]|\d{1,2})\s*[.、:：)]\s*.*', actions):
        for verb in re.finditer(weak, line, re.ASCII):
            if stored(headings) or (re.fullmatch(pronoun, line[verb.end():], re.ASCII) and stored(text)):
                return True
    return False


AMOUNT = (r'(?:US\$|NT\$|\$|(?:USD|NTD|TWD)\s*)\s*(\d[\d,]*(?:\.\d+)?)|'
          r'(\d[\d,]*(?:\.\d+)?)\s*(?:美元|美金|台幣|塊錢|元(?!件|素)|USD|TWD|[Dd]ollars?\b)')


def card_exceeds(card, costs):
    """Why the card's own text asks for more than was declared, or None."""
    import lat_spend
    text = unicodedata.normalize('NFKC', card)
    if re.search(NEW_PAYMENT, text, re.I):
        return '卡片提到新訂閱、升級方案或付款方式'

    def amounts(part):
        return [lat_spend.cents((a or b).replace(',', '')) for a, b in re.findall(AMOUNT, part)]

    options = dict(found(regions(card)[1])[0])
    stated = [(amounts(text), max(value or 0 for value in costs.values())),
              *((amounts(unicodedata.normalize('NFKC', label)), costs.get(letter) or 0)
                for letter, label in options.items())]
    for named, limit in stated:
        if any(value > limit for value in named):
            return f'卡片寫到 {lat_spend.dollars(max(named))}，高於申報的金額'


def option_costs(items):
    """{letter: cents, or None for unknown} from --option-cost LETTER=USD|unknown."""
    import lat_spend
    costs = {}
    for item in items or []:
        letter, _, amount = item.partition('=')
        if not re.fullmatch('[A-Z]', letter) or letter in costs or not amount:
            raise ValueError('Give --option-cost LETTER=USD (0 when it spends nothing, or unknown) once '
                             'for every option')
        costs[letter] = None if amount == 'unknown' else lat_spend.cents(amount)
    return costs


def mislabelled(category, card, action, subject='none'):
    """Whether the title or an option asks for a release, a payment method or an account switch,
    whatever subject the card declares. A Spec or ticket confirmation approves work, not the act."""
    if category in ('spec-confirmation', 'ticket-confirmation'):
        return False
    title, selectable, *_ = regions(card)
    single, multi = found(selectable)
    asked = '\n'.join([title, *(label for _, label in single), *multi])
    # Nothing checks a payment method later. An action question has its own check.
    if re.search(r'信用卡|綁卡|升級[^。？?\n]{0,12}方案', asked) or (
            subject == 'spend' and re.search(NEW_PAYMENT, asked, re.I)):
        return True
    # A switch between the user's accounts must say so in its subject, so the advisors judge it as one.
    if subject != 'account-quota' and re.search(r'切換[^。？?\n]{0,8}帳號(?!按鈕|頁|畫面|選單)', asked):
        return True
    return not action and bool(re.search(
        r'急修上線|hotfix release|(?:推|併|合併)[^。？?\n]{0,8}\bmain\b|(?:部署|上)[^。？?\n]{0,4}正式站|'
        r'\bdeploy\w* [^.?\n]{0,20}production|\bpush\w* [^.?\n]{0,20}\bmain\b', asked, re.I))


def spec_review(workspace, sid, args):
    if args.spec and re.search(r'(?m)^- (?:skip-review:|跳過審查理由：)[ \t]*\S', args.spec.read_text()):
        return
    if args.ticket:
        import lat_ledger
        ledger = lat_ledger.current(workspace, sid)
        if ledger and any(row['stage'] == 'spec-review' and row['status'] == 'done'
                          and str(row['ticket']) == args.ticket for row in lat_ledger.read(ledger)['items']):
            return
    raise ValueError('Provide --ticket with a done spec-review row or --spec containing - skip-review: <reason>')


def delegation(args, votes, choice):
    _, status, word = grants.SCOPES[args.category]
    extra = f'- decided-at: {grants.now().isoformat()}\n'
    # The board shows two supporting opinions. The ballot log retains every vote.
    supporting = [(tool, model, reason) for tool, model, vote, reason in votes if choice == vote]
    history = '\n## 參謀意見\n\n' + ''.join(
        f'- {tool}（{tool} {model}）：agree；{reason}\n'
        for tool, model, reason in supporting[:2])
    if status == 'proxy-confirmed':
        if not args.match or not all(re.fullmatch(r'\S.*? ← 「.+?」\s*\S.*', row) for row in args.match):
            raise ValueError('Provide --match "criterion ← 「user quote」 source" for each acceptance condition')
        history += '\n## 驗收對照\n\n' + ''.join(f'- {row}\n' for row in args.match)
    elif status == 'assumed':
        if not args.assume_class or not args.revert:
            raise ValueError('Supply --assume-class and --revert for an unattended assumption')
        extra += f'- assume-class: {args.assume_class}\n- revert: {args.revert}\n'
    else:
        if not args.sample:
            raise ValueError('Supply --sample with the prototype location')
        extra += f'- sample: {args.sample}\n'
    return status, 'proxy ' + word, extra, history


def line(value):
    if not value.strip() or len(value.splitlines()) != 1 or value != value.strip():
        raise ValueError('Expected one nonempty line without surrounding whitespace')
    return value


def user_order(authority):
    """Keep provenance out of content checks and encoded line breaks out of metadata."""
    source = re.fullmatch(r'user \S.*? ← (.+)', authority or '')
    if not source:
        return None
    quote = source[1]
    if quote.startswith('「') and quote.endswith('」'):
        return quote[1:-1]
    if quote.startswith('"'):
        try:
            order = json.loads(quote)
            order.encode('utf-8')
            return order
        except ValueError:
            return None


def direct_ticket(order, card):
    """Check the quoted evidence. Advisors judge intent and completeness."""
    if not order:
        return False
    changes = re.findall(r'^修改：(.*)$', card, re.M)
    criteria = re.findall(r'^驗收：(.*)$', card, re.M)
    return (bool(changes) and bool(criteria)
            and all(item.strip() and item in order for item in changes + criteria))


def named(words, number):
    """Whether the user's words refer to ticket N as a ticket (#N, N 號, issue N), not as a count."""
    return re.search(rf'(?i)(?:#|\bissues?\s*#?|\btickets?\s*#?)\s*{number}(?!\d)|(?<!\d){number}\s*號',
                     words) is not None


def ticket_numbers(value):
    numbers = (value or '').split(',')
    if not all(re.fullmatch('[0-9]+', n) for n in numbers) or len(set(numbers)) != len(numbers):
        raise ValueError('Give --ticket N, or --ticket N,M,... for tickets split from one user order')
    return numbers


CARD_INPUT = ('stdin is a question card, not the order and the issue. Pipe the user\'s words and the '
              'tracker issue instead, e.g. { echo "<user words>"; gh issue view N --json number,title,body; } '
              '| L ask --category ticket-confirmation ... --as-requested SOURCE; the tool writes the card.')
CHANGES = r'要做|修改|做什麼|已決定的做法|what to (?:build|do|change)|changes?|scope'
ACCEPTANCE = r'驗收(?:條件)?|expected behaviou?r|acceptance(?: criteria)?'


def clip(text, size):
    text = ' '.join(text.split())
    return text if len(text) <= size else text[:size - 1] + '…'


def section_items(body, heading):
    """Bullet or numbered lines under a heading such as 要做 or 驗收條件, up to the next heading."""
    found = re.search(rf'(?im)^[ \t]*(?:#+[ \t]*)?(?:{heading})(?:[ \t]*[（(][^\n）)]*[）)])?[ \t]*[:：]?[ \t]*$',
                      body)
    if not found:
        return []
    items = []
    for line in body[found.end():].splitlines():
        if re.match(r'[ \t]*#', line) or (items and not line.strip()):
            break
        item = re.match(r'[ \t]*(?:[-*]|\d{1,2}[.)、])[ \t]+(?:\[[ xX]\][ \t]+)?(\S.*)', line)
        if item:
            items.append(item[1])
    return items


def ticket_lines(body):
    """修改 and 驗收 lines for the card: the issue's own words, a few of each."""
    criteria = re.findall(r'(?m)^[ \t]*[-*][ \t]+\[[ xX]\][ \t]+(\S.*)$', body) or section_items(body, ACCEPTANCE)
    changes = [item for item in section_items(body, CHANGES) if item not in criteria]
    return changes, criteria


def plain_text(text):
    """User words as plain lines: no indentation or fence the panel would show as code, and no
    line the panel would read as its own structure."""
    lines = [re.sub(r'^(?:>\s*)+', lambda quote: '> ' * quote[0].count('>'), line.strip())
             for line in text.strip().splitlines()]
    text = re.sub(r'\n{3,}', '\n\n', '\n'.join(lines))
    # A fence anywhere (in a quote or a list too) could open a code block: escape every mark.
    text = re.sub(r'`{3,}|~{3,}', lambda fence: ''.join('\\' + mark for mark in fence[0]), text)
    return re.sub(r'^(?=#|答覆：|- \[[ xX]\] 送出|【)', ' ', text, flags=re.M)


def intro(body):
    """The issue's opening words, before its first heading or list."""
    found = re.search(r'(?m)^[ \t]*(?:#|[-*][ \t]|\d{1,2}[.)、][ \t])', body)
    return body[:found.start() if found else len(body)].strip()


def ticket_block(issue, per_ticket, several):
    """The issue's 修改 and 驗收 lines for the card body, and the full list of what it leaves out."""
    changes, criteria = ticket_lines(issue['body'])
    items = [f'修改：{c}' for c in changes] + [f'驗收：{c}' for c in criteria]
    picked = set(range(min(len(changes), max(per_ticket - 1, 0) if several else 3)))
    picked |= {len(changes) + i for i in range(min(len(criteria), per_ticket))}
    lines = []
    if several:
        name = issue.get('title') if isinstance(issue.get('title'), str) else ''
        lines.append(f"**#{issue['number']}" + (f'「{clip(name, 30)}」' if name.strip() else '')
                     + f'**：驗收 {len(criteria)} 項' + ('' if items else '，原文在詳細資訊'))
    lines += [clip(item, 120) for i, item in enumerate(items) if i in picked]
    if len(items) > len(picked):
        lines.append(f'（另有 {len(items) - len(picked)} 項，見詳細資訊）')
    # Whatever the body leaves out or cuts short is in the details, where the user can read it.
    rest = [item for i, item in enumerate(items) if i not in picked or len(' '.join(item.split())) > 120]
    hidden = ''
    if rest:
        hidden = (f"其餘項目（#{issue['number']}）：\n" if several else '其餘項目：\n') + '\n'.join(
            f'- {clip(item, 300)}' for item in rest)
    elif not items and not issue.get('quoted'):
        hidden = (f"#{issue['number']} 原文：\n" if several else '票的原文：\n') + issue['body'].strip()
    return lines, hidden, bool(items)


def issue_card(args, supplied, issues, words):
    """A short card from the issue itself: its title, changes and criteria; the user's words once."""
    if (args.category != 'ticket-confirmation' or args.confirm_option != 'A' or args.match
            or args.authority or not supplied.strip()):
        raise ValueError('Use --as-requested with ticket-confirmation --ticket N --confirm-option A '
                         'and the full user order and issue on stdin, without --authority or --match')
    # Without a tracker object the whole of stdin is the user's words, quoted in full below.
    sources = issues or [dict(number=args.ticket, title=None, body=supplied, quoted=True)]
    several = len(sources) > 1
    if several:
        title = f"照 {'、'.join('#' + str(i['number']) for i in sources)} 這 {len(sources)} 張票做嗎？"
        if len(title) > 40:
            title = f'照同一則要求的這 {len(sources)} 張票做嗎？'
        options, per_ticket = '- A. 全部照票做\n- B. 要調整', 2
    else:
        number, name = sources[0]['number'], sources[0].get('title')
        room = 40 - len(f'照 #{number}「」做嗎？')
        name = f'「{clip(name, room)}」' if isinstance(name, str) and name.strip() and room > 1 else ' '
        title = clip(f'照 #{number}{name}做嗎？', 40)
        options, per_ticket = '- A. 照票做\n- B. 要調整', 4
    while True:
        blocks = [ticket_block(issue, per_ticket, several) for issue in sources]
        main = '\n\n'.join('\n'.join(lines) for lines, _, _ in blocks)
        if len(main) <= 700 or per_ticket == 0:
            break
        per_ticket -= 1
    if not several and not blocks[0][2]:
        main += '\n票裡沒有列出修改或驗收項目，原文在詳細資訊。'
    if words.strip():
        said = plain_text(words)
    elif issues:
        # No words around the issue: its opening paragraph usually quotes the request.
        # An issue without a list shows its whole text below instead.
        said = '\n\n'.join(plain_text((f"#{i['number']}：" if several else '') + intro(i['body']))
                           for i, (_, _, listed) in zip(issues, blocks) if listed and intro(i['body']))
    else:
        said = plain_text(supplied)
    if len(said) > 1000:
        # Keep both ends: words appended after a long paste matter as much as the opening.
        said = said[:480] + '\n…（中間省略，全文見決策紀錄）…\n' + said[-480:]
    # An issue's own text already quoted above is not repeated.
    extra = [plain_text(hidden) for issue, (_, hidden, listed) in zip(sources, blocks)
             if hidden and (listed or plain_text(issue['body']) not in said)]
    quote = '\n\n'.join(filter(None, [said, *extra]))
    if len(quote) > 1500:
        quote = quote[:1480] + '…（全文見決策紀錄）'
    details = f'\n\n【詳細資訊】\n{quote}\n【詳細資訊結束】' if quote else ''
    return f'## {title}\n{main.strip()}\n\n{options}{details}'


def fenced(raw):
    """Spans of Markdown code fences: JSON inside one is an example, not the tracker issue."""
    spans, opening = [], None
    for fence in re.finditer(r'(?m)^[ \t]*(`{3,}|~{3,})(.*)$', raw):
        if opening is None:
            opening = fence
        elif fence[1][0] == opening[1][0] and len(fence[1]) >= len(opening[1]) and not fence[2].strip():
            spans.append((opening.start(), fence.end()))
            opening = None
    return spans + ([(opening.start(), len(raw))] if opening is not None else [])


def issue_text(raw, tickets):
    """Decode the tracker issues in stdin without losing instructions on either side.

    Returns the text with each issue body unpacked, the issues and the user's words around them.
    Issues come as `gh issue view N --json number,title,body` objects or one `gh issue view N` page."""
    if re.match(r'\s*## ', raw) and re.search(SINGLE, raw, re.M):
        raise ValueError(CARD_INPUT)
    issues, pieces, words, position = [], [], [], 0
    spans = fenced(raw)
    for start in re.finditer(r'(?m)^[ \t]*(?=\{)', raw):
        if start.start() < position or any(a <= start.start() < b for a, b in spans):
            continue
        try:
            item, end = json.JSONDecoder().raw_decode(raw, start.end())
        except ValueError:
            continue
        if not isinstance(item, dict) or 'number' not in item or not isinstance(item.get('body'), str):
            continue
        if str(item['number']) not in tickets:
            raise ValueError('Use the supplied issue number for --ticket')
        body = item.pop('body')
        issues.append(dict(item, body=body))
        pieces += [raw[position:start.end()], json.dumps(item, ensure_ascii=False) + '\n' + body + '\n']
        words.append(raw[position:start.start()])
        position = end
    page = re.search(r'(?m)^title:\t(.*)\n(?:[\w-]+:\t?.*\n)*?--\n', raw)
    number = page and re.search(r'(?m)^number:\t(\d+)$', page[0])
    if not issues and len(tickets) == 1 and number:
        if number[1] != tickets[0]:
            raise ValueError('Use the supplied issue number for --ticket')
        # gh's plain page cannot show where the issue ends, so every word of stdin but gh's own
        # header lines stays visible.
        return raw, [dict(number=tickets[0], title=page[1], body=raw[page.end():])], \
            raw[:page.start()] + raw[page.end():]
    if (issues or len(tickets) > 1) and sorted(str(i['number']) for i in issues) != sorted(tickets):
        raise ValueError('Pipe one gh issue view N --json number,title,body object per --ticket number')
    words.append(raw[position:])
    return ''.join(pieces) + raw[position:], issues, '\n'.join(w.strip() for w in words if w.strip())


def issue_order(order, ticket):
    if not order or not re.search(rf'(?<!\d){ticket}(?!\d)', order):
        return False
    # Require both scope and completion evidence. Advisors still check intent and conflicts.
    parts = re.split(r'(?im)^[ \t]*(?:#+[ \t]*)?(?:驗收條件|expected behaviou?r|acceptance(?: criteria)?)'
                     r'(?:[ \t]*[（(][^\n）)]*[）)])?[ \t]*(?:[:：]|$)|^[ \t]*[-*] +\[ \] +', order, maxsplit=1)
    return len(parts) == 2 and all(part.strip() for part in parts)


def judged(args):
    """Whether words about money or deletion are left to the advisors: confirming a ticket or a Spec, or a
    requirement trade-off, that declares no subject and runs no action (#1070)."""
    return args.category in ON_BEHALF and args.subject[0] == 'none' and not args.action


def route(args, card, order, consensus, rules, advisable, cost=False, deletion=False):
    """`advisable` is false for an action question only the user may answer; `cost`: every option's
    new charge is declared and the yes option's is known and within the limits; `deletion`: the
    declared deletion can be undone, as lat_deletion checked."""
    from lat_ask_votes import OPEN, SETTLEABLE
    evidence = card
    if args.category == 'ticket-confirmation':
        evidence = '\n'.join([card, order or args.authority or '', *(args.match or [])])
    elif args.category == 'spec-confirmation':
        evidence = card + '\n' + consensus
    subject = args.subject[0]
    from lat_ask_votes import LIMIT_RULE, MONEY_OR_DELETION
    settleable = ('none', *OPEN, *SETTLEABLE, *(['spend'] if cost else []),
                  *(['delete-user-data'] if deletion else []))
    rules = [rule for rule in rules if rule != LIMIT_RULE and not (cost and rule == 'spend')
             and not (deletion and rule == 'delete-user-data')]
    if judged(args):  # An advisor's mark decides these; the user's other rules still match by their words.
        named = [rule for rule in rules if rule not in ('spend', 'delete-user-data')
                 and not re.search(MONEY_OR_DELETION, rule)]
        text = unicodedata.normalize('NFKC', evidence).casefold()
        worded = any(unicodedata.normalize('NFKC', rule).casefold() in text for rule in [*named, 'must-ask'])
    else:
        worded = keyword_backstop(args.category, evidence, rules, money=not cost, paid=subject == 'account-quota',
                                 deletion=not deletion)
    if (subject not in settleable or worded
            or mislabelled(args.category, card, args.action, subject)):
        return 'must-ask-user'
    if not advisable or args.category in ('help', 'preauth-ask', 'user-account'):
        return 'ask-user'
    return 'advisors'


# How far back the user's replies reach an action question, and how much of them.
ANSWER_DAYS, ANSWER_BUDGET = 7, 20000
# Errs toward refusal: such a reply is never left out.
NO_WORDS = r'不|別|勿|暫緩|先停|取消|維持|拒|否|(?i:\bno\b|\bnot\b|don\'t)'


def reply_time(heading, data, path):
    """When a reply was given: its heading's time or date, else when it was asked, else the file."""
    for text in (heading, data.get('asked-at', '')):
        found = re.search(r'\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?', text)
        if not found:
            continue
        try:
            # A date alone counts to the end of that day in Taipei.
            moment = datetime.fromisoformat(found[0] if 'T' in found[0] else found[0] + 'T23:59:59')
        except ValueError:
            continue
        return moment if moment.tzinfo else moment.replace(tzinfo=ZoneInfo('Asia/Taipei'))
    return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)


def recent_user_answers(workspace):
    """The user's own replies of the last days to questions without an action, verbatim, newest
    answer first: a 「不」there covers the action too, and only the advisors can tell whether it is
    the same matter. Returns (entries, how many were left out, whether a refusal was among them)."""
    import lat_preauth
    import lat_spend
    found, since = [], grants.now() - timedelta(days=ANSWER_DAYS)
    for path in (shared(workspace) / 'decisions').glob('*.md'):
        text = path.read_text()
        data = fields(text)
        if 'action' in data:
            continue
        options = lat_preauth.option_labels(data)
        for heading in lat_preauth.ANSWER_HEADINGS:
            for section in lat_preauth.sections(text, heading):
                when = reply_time(section[0], data, path)
                said = lat_preauth.one_line(lat_preauth.recorded(section))
                if not said or when < since:
                    continue
                kind, letter = lat_preauth.read_choice(said, data)
                label = options.get(letter, '')
                entry = dict(id=path.stem, question=data.get('question'), options=data.get('options'),
                             answer=said)
                # An option the card marks as yes or paid is no refusal, whatever its words say.
                approved = kind == 'option' and (letter == data.get('yes-option', '').split(' ', 1)[0]
                                                 or lat_spend.option_cost(data, letter)[0])
                refused = kind == 'no' or not approved and bool(re.search(NO_WORDS, f'{said} {label}'))
                found.append((when, refused, entry))
    found.sort(key=lambda item: item[0], reverse=True)
    kept, used, lost = [], 0, []
    for when, refused, entry in sorted(found, key=lambda item: not item[1]):
        size = len(json.dumps(entry, ensure_ascii=False))
        if used + size > ANSWER_BUDGET:
            lost.append(refused)
            continue
        used += size
        kept.append((when, entry))
    return [entry for _, entry in sorted(kept, key=lambda item: item[0], reverse=True)], len(lost), any(lost)


def cost_note(card, reason):
    """The card with why the tool did not let the advisors approve the charge."""
    line = f'{MARK}{reason}。'
    option = re.search(SINGLE, card, re.M)
    at = option.start() if option else len(card)
    result = card[:at].rstrip('\n') + '\n\n' + line + '\n\n' + card[at:]
    parse(result)
    return result.rstrip('\n')


def submit(args):
    from lat_ask_votes import OPEN, SETTLEABLE, consult
    import lat_spend
    from lat_deletion import KEPT, Deletion, command, describe, literal
    workspace, sid, number = session(args)
    if args.withdraw:
        data = withdraw(workspace, sid, args.withdraw, args.reason or '', args.source or '')
        print(f'{args.withdraw} withdrawn. That is no answer and no consent.')
        if row := data.get('blocked-row'):
            print(f'Row {row} stays blocked: {row_remedy(workspace, args.withdraw, data)}.')
        return
    if args.reason is not None or args.source is not None:
        raise ValueError('--reason and --source go with --withdraw ID')
    if args.publish:
        text = decision(workspace, args.publish).read_text()
        data = fields(text)
        if data.get('session') != sid or data.get('status') != 'pending' or data.get('version') != 'r1':
            raise ValueError('Republish only your own pending r1 question')
        # The user answers it now, so its vote may no longer settle it. `publishing` lets a sweep finish this.
        if voting(data) and not set_advisor(decision(workspace, args.publish), 'voting', 'publishing'):
            raise ValueError(f'The vote on {args.publish} just ended. Read its record and retry')
        card = json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        card = upgrade_escalation(decision(workspace, args.publish), card)
        heading, _, body = card.partition('\n')
        row = associated_row(data, number)
        replaces = data.get('replaces')
        block_row = needs_block(workspace, sid, row, args.publish, replaces, share='label-card' in data)
        finish_pending(workspace, sid, args.publish, heading[3:], body.strip('\n'),
                       row if block_row else None, replaces=replaces, share='label-card' in data)
        set_advisor(decision(workspace, args.publish), 'publishing', 'needs-human')
        print(f'DECIDE: {args.publish} r1')
        return
    if args.reopen:
        reopen(workspace, sid, args.reopen, number, grants.now(), client=args.client)
        print(f'DECIDE: {args.reopen} r1')
        return
    rules = subjects()
    restricted = [rule for rule in rules if rule not in (*OPEN, *SETTLEABLE)]
    if not args.subject or len(args.subject) != 1 or args.subject[0] not in ['none', *rules]:
        raise ValueError('Declare exactly one --subject from: none, ' + ', '.join(rules))
    subject = args.subject[0]
    costs = option_costs(args.option_cost)
    if costs and subject != 'spend':
        raise ValueError('--option-cost goes with --subject spend')
    declares = any(value is not None for value in (args.delete_path, args.restore, args.backup, args.keep_days,
                                                     args.keep_option))
    if declares and (subject != 'delete-user-data' or args.category != 'other' or args.action):
        raise ValueError('--delete-path, --keep-option, --restore, --backup and --keep-days go with --subject delete-user-data '
                         '--category other, without --action')
    if args.row is not None and args.row < 1:
        raise ValueError('Supply a positive ledger row number')
    if args.blocked_work and args.row is None:
        raise ValueError('Supply --row N for dependent work so a pending question blocks its ledger row')
    if args.replaces:
        old = decision(workspace, args.replaces)
        data = fields(old.read_text()) if old.exists() else {}
        if (data.get('status') == 'withdrawn' and 'blocked-row' in data and owns(sid, data)
                and not replaceable(workspace, data)):
            raise ValueError(f'{args.replaces}: {row_remedy(workspace, args.replaces, data)}')
        if args.row is None or data.get('session') != sid or data.get('status') != 'withdrawn':
            raise ValueError('--replaces takes a withdrawn question of this session and the --row it blocks')
    if not card_piped(sys.stdin):
        raise ValueError("The card comes on standard input and none was piped. Add it to the same command: "
                         "<<'EOF' on the last line, then the card, then EOF")
    raw = sys.stdin.read()
    if args.as_requested:
        tickets = ticket_numbers(args.ticket)
        supplied, issues, words = issue_text(raw, tickets)
        card = issue_card(args, supplied, issues, words)
    else:
        supplied, card = None, raw
    if args.as_requested:
        args.authority = f'user {args.as_requested} ← ' + json.dumps(raw)
    card = choices(card, args.category, args.free_text, args.action_only)
    _, _, options = parse(card)
    from lat_preauth import FILL_IN, YES_PLACEHOLDER
    if args.confirm_option == YES_PLACEHOLDER or any(FILL_IN in label for label in options.values()):
        raise ValueError('Fill in the template first: write what each option means, and give --confirm-option the '
                         'letter of the yes option, the one that allows the thing')
    if any(ALWAYS in label for label in options.values()):
        raise ValueError(f'The tool adds the option「{ALWAYS}」itself when the user has approved this often enough; '
                         'leave it out of the card')
    shown, advisable = [], True
    single = found(regions(card)[1])[0]
    if subject == 'spend' and (costs or single) and args.confirm_option not in options:
        raise ValueError('A spend question needs --confirm-option LETTER, the card option that spends the '
                         'money: the user\'s yes is booked by it')
    if costs and set(costs) != set(options):
        raise ValueError(f'State the cost of every option with --option-cost, {", ".join(options)}; 0 for '
                         'one that spends nothing')
    if declares and args.confirm_option not in options:
        raise ValueError('A declared deletion needs --confirm-option LETTER, the card option that deletes')
    cost = costs.get(args.confirm_option)  # of the yes option; None when unknown or not stated
    if args.action:
        if args.action.split()[0] == 'install-host':
            from lat_preauth import INSTALL_HOST_WAY
            raise ValueError(INSTALL_HOST_WAY)
        if args.confirm_option not in options:
            command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).with_name('lat.py')),
                                  *sys.argv[1:]]) + ' --confirm-option <LETTER>'
            raise ValueError('--action needs --confirm-option LETTER, the card option that means yes (one of '
                             f"{', '.join(options) or 'none: write the options as A. and B.'}). Run again with the "
                             f'same card on stdin: {command}')
        import lat_preauth
        other = Path(args.workspace).resolve() if args.workspace else None
        if args.controller_workspace and (lat_preauth.shared_lat_dir(Path(args.controller_workspace)).resolve()
                                          != lat_preauth.shared_lat_dir(workspace).resolve()):
            raise ValueError(f'--controller-workspace is not the workspace of this session ({workspace})')
        action_line, shown, cannot_fix, kinds = lat_preauth.open_reasons(
            args.action, other or workspace, sid, args.controller_workspace)
        advisable = not lat_preauth.advisor_blocker(action_line, other or workspace, sid,
                                                    shared(workspace) / 'decisions', args.controller_workspace)
        if advisable and 'missing-record' in kinds and not (
                re.search(r'審查|\breview', card, re.I) and re.search(r'測試|驗收|\btest|\bQA\b', card, re.I)):
            raise ValueError('The advisors decide this merge without its records, so the card must state what '
                             'review and which tests were really done (審查、測試), or that none was')
        card = with_open_reasons(card, shown, cannot_fix, chinese_reasons(args, shown, cannot_fix))
    category = args.category
    metadata = spec = consensus = ''
    if category == 'spec-confirmation':
        from lat_consensus import validate
        spec_review(workspace, sid, args)
        if not args.spec:
            raise ValueError('Give --spec FILE to record its consensus')
        spec = args.spec.read_text()
        metadata = '- category: spec-confirmation\n' + validate(spec) + '\n'
        consensus = re.split(r'(?m)^#', spec, maxsplit=1)[0]
    if category == 'help':
        if not args.tried:
            raise ValueError('Give --tried with the steps already attempted')
        metadata = f'- kind: help\n- tried: {args.tried}\n'
    path = grants.file(workspace, sid, number)
    grant = grants.active(grants.read(path))
    ticket = category == 'ticket-confirmation'
    order = user_order(args.authority) if ticket else None
    if args.as_requested:
        # Several tickets: each needs its own completion evidence, not one shared criteria list.
        # The user's own words must name every ticket; the issue objects alone always would.
        each = issues if len(issues) > 1 else []
        direct = ticket and not grant and all(issue_order(supplied, n) for n in tickets) and all(
            named(words, i['number']) and issue_order(f"#{i['number']}\n{i['body']}",
                                                                           str(i['number'])) for i in each)
    else:
        direct = ticket and not grant and direct_ticket(order, card)
    evidence = raw + '\n' + supplied if args.as_requested else order
    over = (card_exceeds(card, costs) if costs else None) or (lat_spend.refusal(workspace, cost) if cost else None)
    declared = cost is not None and not over
    deletion = Deletion(workspace, shared(workspace) / 'decisions', rules, args.delete_path, args.restore,
                        args.backup, args.keep_days) if declares else None
    if deletion:
        deletion.read_card(card, options, args.confirm_option, args.keep_option)
    over = over or (deletion and deletion.problem)
    undoable = deletion is not None and not over
    routing = route(args, card, evidence, consensus, restricted, advisable, declared, undoable)
    if undoable:  # From here on the card says what the tool checked, and its options only that.
        card = deletion.write_card(card, args.confirm_option, args.keep_option)
        options = parse(card)[2]
    if over or broken_settings():
        routing = 'must-ask-user'
    if args.replaces and routing == 'advisors':
        # A row blocked for a human answer only unblocks after one.
        routing = 'ask-user'
    hands_on = None
    sampled = grant and category == 'sample' and grant['scope'][grants.SCOPES[category][0]]
    if routing == 'advisors' and not args.action and not sampled:
        # The model may only send a card to the user; without a score the vote runs as usual.
        from lat_session import HANDS_ON_THRESHOLD, hands_on_probability
        score = hands_on_probability(card)
        if score is not None and score >= HANDS_ON_THRESHOLD:
            routing, hands_on = 'ask-user', score
    context = dict(card=card, confirm_option=args.confirm_option, category=category,
                   authority=args.authority, direct_ticket=direct,
                   grant=grant, acceptance=args.match, sample=args.sample, assumption=args.assume_class,
                   revert=args.revert, action=args.action)
    if undoable:
        context['deletion'] = deletion.context()
    if args.action or undoable:
        answers, left_out, lost_refusal = recent_user_answers(workspace)
        if answers or left_out:
            context['user_answers'] = answers
        if left_out:
            context['user_answers_left_out'] = left_out
        if lost_refusal:
            routing = 'must-ask-user'
    charges = None
    if declared:
        charges = ', '.join(f"{letter} {'unknown' if value is None else lat_spend.dollars(value)}"
                            for letter, value in sorted(costs.items()))
        context['option_costs'] = charges
    choice, votes, history = 'human', [], ''
    if order:
        context['user_order'] = order
    if spec:
        context['spec'] = spec
    if args.as_requested:
        context['as_requested'] = True
    # No vote could settle an action only the user may approve, and nobody can try a build for them.
    if routing != 'must-ask-user' and advisable and category != 'help' and hands_on is None:
        behalf = category in ON_BEHALF or bool(args.action) or subject in (*OPEN, *SETTLEABLE) or declared or undoable
        choice, votes, history = consult(context, options, bool(grant), restricted, behalf, cost=charges,
                                         by_item=judged(args), deletion=context.get('deletion'))
    status, advisor, extra = 'pending', 'needs-human', f'- subject: {subject}\n' + metadata
    always_scope, scope_lines = None, ''
    if hands_on is not None:
        extra += f'- hands-on: {hands_on:.2f}\n'
    if args.action:
        import lat_preauth_always
        # What a card says about money or the user's data is its own question every time.
        if subject not in ('none', 'publish') or keyword_backstop(category, raw, restricted):
            never = '題目涉及花費、刪除資料或其他一律要問的事'
        else:
            always_scope, never = lat_preauth_always.scope(action_line, other or workspace, sid,
                                                           args.controller_workspace)
        scope_lines = (f'- always-scope: {json.dumps(always_scope, ensure_ascii=False)}\n' if always_scope
                       else f'- always-never: {line(never)}\n')
        if action_line.split()[0] in lat_preauth.DEPLOY_ACTIONS:
            target = lat_preauth_always.current_target(lat_preauth.load_layers(other or workspace)[0],
                                                       action_line.split()[0])
            scope_lines += f'- action-target: {json.dumps(target, ensure_ascii=False)}\n'
    # A grant can expire or be revoked while deliberation is in flight.
    with locked(path):
        if grant and grant != grants.active(grants.read(path)):
            choice, grant = 'human', None
        if grant:
            extra += f"- grant: r{number} v{grant['version']}\n"
        if args.action:
            label = RECOMMENDATION_SUFFIX.sub('', options[args.confirm_option])
            keys = [key for reason in shown for key in lat_preauth.reason_keys(reason)]
            extra += (f'- action: {action_line}\n- confirm-option: {args.confirm_option} {label}\n'
                      f'- action-reasons: {json.dumps(keys, ensure_ascii=False)}\n- offer-revision: r1\n'
                      + (f'- action-workspace: {other}\n' if other else '') + scope_lines)
        if args.confirm_option in options and not args.action:
            extra += f'- yes-option: {args.confirm_option} {RECOMMENDATION_SUFFIX.sub("", options[args.confirm_option])}\n'
        if costs:
            stated = {letter: 'unknown' if value is None else f'{value // 100}.{value % 100:02d}'
                      for letter, value in costs.items()}
            extra += f'- option-costs: {json.dumps(stated)}\n'
        if deletion:
            extra += deletion.declared()
        booking, shown_cost, restore = None, cost, None
        if routing == 'advisors' and undoable and choice == args.confirm_option:
            over = deletion.recheck()  # The vote took a while.
            if over:
                choice = 'human'
            else:
                restore = deletion.record()
        approves = restore or (KEPT if undoable and choice == args.keep_option else '')
        if routing == 'advisors' and declared and choice in options:
            # The winner is what is checked and booked, in one locked step: the vote took a while.
            shown_cost = costs[choice]
            if shown_cost is None:
                over = f'選項 {choice} 的金額不明'
            elif shown_cost:
                booking, over = lat_spend.book(workspace, shown_cost, title_of(card))
            if over:
                choice, shown_cost = 'human', cost
        if shown_cost:
            extra += f'- cost-usd: {shown_cost // 100}.{shown_cost % 100:02d}\n'
        if over:
            card = cost_note(card, literal(over) if deletion else over)
        if routing == 'advisors' and choice != 'human' and rules == subjects():
            # A grant's proxy confirmation needs the affirmative option and its evidence.
            confirmed = not ticket or (choice == args.confirm_option and args.match)
            if (category in ON_BEHALF or args.action or subject in SETTLEABLE or declared or undoable) and choice not in options:
                choice = 'human'
            elif (grant and not args.action and category in grants.SCOPES and grant['scope'][grants.SCOPES[category][0]]
                    and confirmed):
                status, advisor, metadata, opinions = delegation(args, votes, choice)
                extra += metadata
                history += opinions
            else:
                status, advisor = 'advisor-resolved', 'resolved'
                verdict, opinions = ballots(votes, choice)
                extra += (f'- authority: {args.authority or "LAT 2 " + category}\n'
                          f'- settled-by: {verdict}\n')
                history += '\n## 參謀意見\n\n' + ''.join(
                    f'- {who}，{model}：{reason}\n' for who, model, _, reason in opinions)
        if status != 'pending':
            extra += f'- choice: {choice} {options.get(choice, "")}\n' + approves
        else:
            if args.as_requested:
                history += '\n## Request\n\n    ' + json.dumps(supplied, ensure_ascii=False) + '\n'
            if always_scope and lat_preauth_always.repeated(shared(workspace) / 'decisions', other or workspace,
                                                            always_scope):
                card, letter = lat_preauth_always.with_option(card, always_scope, other or workspace)
                if letter:
                    extra += f'- always-option: {letter} {ALWAYS}\n'
            history += '\n## Original\n\n    ' + json.dumps(card, ensure_ascii=False) + '\n'
            card = with_reasons(card, votes)
        blocked = args.blocked_work or (f'row {args.row}' if args.row is not None else '未指定')
        try:
            if booking and status == 'pending':  # The vote no longer settles it: nothing is spent yet.
                lat_spend.unbook(booking)
                booking = None
            key = save(workspace, sid, card, blocked, status, advisor, extra, history, args.row, number,
                       args.free_text, replaces=args.replaces, action_only=args.action_only)
            if booking:
                lat_spend.tag(booking, key, choice)
        except BaseException:
            if booking:
                lat_spend.unbook(booking)
            raise
    def approved(key):
        return lat_preauth.approved_do_command(
            action_line, key, other, other and (args.controller_workspace or (
                workspace if lat_preauth.shared_lat_dir(other).resolve()
                != lat_preauth.shared_lat_dir(workspace).resolve() else None)))

    if status == 'pending':
        print(f'Stop dependent work: {blocked}\nDECIDE: {key} r1')
        if args.action and args.action.split()[0] in ('merge', 'push', 'deploy-test', 'deploy-preview', 'deploy-prod'):
            print('After the yes, run: ' + approved(key))
    else:
        print(f'{key} {status} {choice}')
        if args.action and choice == args.confirm_option:
            print('The advisors said yes; run: ' + approved(key))
        if restore:
            print('Carry it out with this command only; it checks again first: ' + command(key, args.client))
        if (status == 'advisor-resolved' and choice in options
                and (category in ON_BEHALF or args.action or subject in (*OPEN, *SETTLEABLE) or declared or undoable)):
            try:
                show_settlement(workspace, sid, key, card, choice, votes,
                                shown_cost and lat_spend.dollars(shown_cost),
                                restore and describe(fields(restore)))
            except (OSError, ValueError) as error:
                print(f'{key} is settled but not listed on the board; tell the user: {error}', file=sys.stderr)


CARD_WAIT = 5  # seconds; a heredoc or file is readable at once


def card_piped(stream):
    """False for a terminal and for an input nothing arrives on, such as the open socket an agent's
    shell gives a command without a heredoc: reading it would hang until the tool's time limit."""
    try:
        return not stream.isatty() and bool(select.select([stream], [], [], CARD_WAIT)[0])
    except (OSError, ValueError):  # no real descriptor, as when a test passes a string
        return True


def register(subparsers):
    grants.configure(subparsers)
    ask = subparsers.add_parser('ask', help='Read ## title and body from stdin')
    ask.add_argument('--client', choices=('codex', 'claude', 'agy'), default='codex')
    group = ask.add_mutually_exclusive_group(required=True)
    group.add_argument('--category', type=line, help='technical, assumption, sample, '
                       'ticket-confirmation, spec-confirmation, requirement or other')
    group.add_argument('--reopen', metavar='ID')
    group.add_argument('--publish', metavar='ID', help='Recover after a panel write failure')
    group.add_argument('--withdraw', metavar='ID', help='Take back a pending question that no longer needs an '
                       'answer; needs --reason and --source')
    ask.add_argument('--reason', help='with --withdraw: why it no longer applies')
    ask.add_argument('--source', help='with --withdraw: what shows that (message, commit, report)')
    ask.add_argument('--row', type=int, help='Block this ledger row and dependents until answered')
    ask.add_argument('--replaces', metavar='ID',
                     help='Move the --row block from this withdrawn question to the new one')
    ask.add_argument('--subject', action='append', help='Required for new cards: none, spend, '
                     'delete-user-data, account-quota, publish, launch-experience or one global must_ask item')
    ask.add_argument('--option-cost', action='append', metavar='LETTER=USD', help='With --subject spend, '
                     'once per option: its new charge in US dollars, 0 for none, or unknown')
    ask.add_argument('--delete-path', action='append', metavar='PATH', help='With --subject delete-user-data, once '
                     'per file or folder the --confirm-option deletes: its full path')
    ask.add_argument('--keep-option', metavar='LETTER', help='with --delete-path: the other option, which keeps the data')
    ask.add_argument('--restore', choices=('trash', 'backup'), help='with --delete-path: how it comes back')
    ask.add_argument('--backup', action='append', metavar='PATH', help='with --restore backup: a plain copy of each '
                     '--delete-path, in the same order')
    ask.add_argument('--keep-days', type=int, help='with --delete-path: days it stays restorable, at least 30')
    ask.add_argument('--authority', type=line, help='Existing authorization or user SOURCE ← 「verbatim order」 for a short ticket')
    ask.add_argument('--blocked-work', type=line, help='Work description, requires --row')
    ask.add_argument('--confirm-option', help='Affirmative option letter for a short-flow ticket; a grant needs it')
    ask.add_argument('--as-requested', type=line, metavar='SOURCE',
                     help='Read the full user order including the unchanged issue on stdin')
    ask.add_argument('--ticket')
    ask.add_argument('--spec', type=Path, help='Spec with consensus block for spec-confirmation')
    ask.add_argument('--tried', type=line, help='Required for --category help')
    answer = ask.add_mutually_exclusive_group()
    answer.add_argument('--action-only', action='store_true',
                        help='For --category help, mark a plain one-action card with 已完成')
    answer.add_argument('--free-text', action='store_true',
                        help='Allow a card without options when the user must type the answer, e.g. an account name')
    ask.add_argument('--action', type=line, help='Preauthorization action that needs approval')
    ask.add_argument('--workspace', help="with --action: the action's repository, as for preauth do")
    ask.add_argument('--controller-workspace', help="with --action: the controller's own repo")
    ask.add_argument('--reason-zh', action='append', help='with --action: N=<one Chinese line> per listed reason')
    ask.add_argument('--reason-set', help='printed with the reasons that --reason-zh numbers')
    ask.add_argument('--match', action='append', type=line)
    ask.add_argument('--assume-class', choices=('naming', 'ui-detail', 'test', 'setting-default', 'ordering'))
    ask.add_argument('--revert', type=line)
    ask.add_argument('--sample', type=line)
    ask.set_defaults(func=submit)
