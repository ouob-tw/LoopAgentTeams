"""Question cards written in a controller's reply (#975): a last line `DECIDE:` without an ID publishes them.

The Stop hook records the card and blocks its ledger row, then ends. A detached `card-vote` process asks
the advisors. Until it publishes or settles the card, the record says `- advisor: voting` and the board
does not list it. The process holds the card's vote lock, so `sweep` can tell when it died.
"""
import fcntl
import hashlib
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

import lat_ask
import lat_ask_grants as grants

ANNOUNCED = re.compile(r'[A-Za-z0-9_.-]+[ \t]+r[0-9]+(?![\w-])')
OPTION = re.compile(r'^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?([A-Z])(?:\*\*)?[ \t]*[.、)）:：][ \t]*(?:\*\*[ \t]*)?(?=\S)', re.M)
HEADING = re.compile(r'^(#{1,6})[ \t]+(\S.*)$', re.M)
SENTENCE = re.compile(r'[^。！？!?；;\n]+[。！？!?]?')
LINK = re.compile(r'\[([^\[\]\n]*)\]\([^()\s]*\)')
TICKET = re.compile(r'(?<![\w#&/.-])(?:[\w.-]+/[\w.-]+)?#[1-9]\d*(?!\w)')
ROW = re.compile(r'(?:\brow[ \t]+|^[ \t]*(?=none[ \t]*$))(\d+|none)\b', re.I)
FORM = ('Write the question above the last line as\n## <question, at most 40 characters>\n<one sentence of context>\n\n'
        '- A. <option>\n- B. <option>\n\nor leave the options out for one action the user must do, '
        'then end with DECIDE: on its own line.')
# What only the user can do or see. Advisors cannot know the answer, and a recommended one would lead the user.
ACTION = re.compile(r'(?:麻煩)?請(?:你|您|帳號本人|先|再|現在|實際|用手機)*'
                    r'(?:看|到|在|打開|開啟|解鎖|登入|重新|按|掃|插|拔|試|聽|拿|檢查|允許)')
CHOOSING = re.compile(r'選|挑|哪|決定|要不要|是否要')
SEEN = re.compile(r'清楚|正常|看得|聽得|收到|出現|有(?:畫面|聲音|反應|顯示)|能用|可以用|會動|沒問題|^成功')
NOT_SEEN = re.compile(r'不清楚|不正常|異常|模糊|看不|聽不|不能用|不會動|有問題|^失敗'
                      r'|沒(?:有)?(?:看到|聽到|收到|出現|顯示|畫面|聲音|反應)')
ADVICE = re.compile(r'[ \t]*[（(](?:建議|推薦)[）)][ \t]*$', re.M)
made = []  # Cards this hook run recorded or found again, in the order the reply asks them.
votes = {}  # Vote locks this hook run holds for the processes it will start: key -> file descriptor.


def asks(summary):
    """Whether a `DECIDE:` line names no question yet, so the reply itself holds it."""
    return not ANNOUNCED.search(summary) and not re.search(r'(?<![\w.-])D[0-9]+(?![\w-])', summary, re.ASCII)


def plain(text):
    return re.sub(r'\*\*|__|`', '', LINK.sub(r'\1', text)).strip()


def above_label(message):
    return '\n'.join(message.rstrip().splitlines()[:-1]).strip('\n')


def headed(title, body):
    """A card whose title fits; a longer question stays complete in the body."""
    title = plain(title).rstrip('：:')
    if len(title) > 40:
        body, title = f'{title}\n{body}'.strip('\n'), title[:39] + '…'
    return f'## {title}\n{body}'.rstrip('\n')


def has_options(text):
    return len(OPTION.findall(text)) >= 2 or bool(re.search(lat_ask.MULTI, text, re.M))


def drafts(message):
    """The cards written in a reply: headed questions, else a question line with options, else its last paragraph."""
    text = above_label(message)
    code = lat_ask.fenced(text)
    heads = [h for h in HEADING.finditer(text) if not any(a <= h.start() < b for a, b in code)]
    if any(len(h[1]) == 2 for h in heads):
        heads = [h for h in heads if len(h[1]) <= 2]  # Deeper headings belong to the card they are in.
    parts = [(h[2], text[h.end():heads[i + 1].start() if i + 1 < len(heads) else len(text)].strip('\n'))
             for i, h in enumerate(heads)]
    asked = [(title, body) for title, body in parts if has_options(body) or ACTION.match(plain(title))]
    if not asked and has_options(text):
        first = re.search(lat_ask.MULTI, text, re.M) or OPTION.search(text)
        before = text[:first.start()].rstrip('\n').splitlines()
        at = next((i for i in range(len(before) - 1, -1, -1) if re.search(r'[？?][*_ \t]*$', before[i])), None)
        if at is None:
            return []
        context = '\n'.join(before[:at]).rstrip('\n').rpartition('\n\n')[2]
        asked = [(before[at], '\n'.join(filter(None, [context, *before[at + 1:]])) + '\n\n' + text[first.start():])]
    if not asked and parts:
        asked = parts[-1:]
    if not asked and text.strip():
        last = text.strip().rpartition('\n\n')[2]
        sentence = SENTENCE.search(last)
        asked = [(sentence[0], last)] if sentence else []
    return [finished(headed(title, OPTION.sub(r'- \1. ', body))) for title, body in asked]


def user_only(card):
    """Whether only the user can answer: an action, or a check of something only they can see."""
    title, selectable, *_ = lat_ask.regions(card)
    single, multi = lat_ask.found(selectable)
    if not single and not multi:
        return True
    labels = [ADVICE.sub('', label) for _, label in single]
    return bool(ACTION.match(title) and not CHOOSING.search(title)
                or any(NOT_SEEN.search(label) for label in labels)
                and any(SEEN.search(label) and not NOT_SEEN.search(label) for label in labels))


def finished(card):
    """The card as it is published: checked against the limits, and without advice only the user can give."""
    title, selectable, advice, details, visuals = lat_ask.regions(card)
    if user_only(card):
        # The paragraphs after the ➡️ one are not advice.
        card = lat_ask.assemble(title, ADVICE.sub('', selectable), advice.partition('\n\n')[2], details, visuals)
    return lat_ask.choices(card, None if has_options(card) else 'help', False)


def identity(card):
    """The same question asked again keeps its card, also when the reply around it or a link changed."""
    title, selectable, *_ = lat_ask.regions(card)
    single, multi = lat_ask.found(selectable)
    labels = [plain(ADVICE.sub('', label)) for label in [*(label for _, label in single), *multi]]
    tickets = sorted(set(TICKET.findall(LINK.sub(r'\1', card))))
    return hashlib.sha256(repr((title, labels, tickets)).encode()).hexdigest()[:16]


def asked_before(workspace, sid, card):
    return next(((key, data) for key, data in lat_ask.records(workspace, sid)
                 if data.get('label-card') == identity(card)
                 and data.get('status') in ('pending', 'advisor-resolved')), (None, {}))


def open_rows(workspace, sid):
    import lat_ledger
    path = lat_ledger.current(workspace, sid)
    items = lat_ledger.read(path)['items'] if path else []
    return [row for row in items if row['status'] not in ('done', 'cancelled')]


def row_for(record, card, message, summary):
    """The ledger row waiting for this card: the one the label names, else the first open row of the one
    ticket the title, the card or the reply names. Raises with the rows to choose from when that is unclear."""
    import lat_ledger
    workspace = Path(record['workspace'])
    rows = open_rows(workspace, record['session_id'])
    if named := ROW.search(summary):
        if named[1].lower() == 'none':
            return None
        if row := next((row for row in rows if row['id'] == int(named[1])), None):
            return row
    elif not rows:
        return None
    else:
        def ticket(text):
            try:
                return lat_ledger.ticket_ref(workspace, text)
            except ValueError:
                return None

        for text in (card.partition('\n')[0], card, above_label(message)):
            refs = {ticket(ref) for ref in TICKET.findall(LINK.sub(r'\1', text))} - {None}
            found = [row for row in rows if ticket(row['ticket']) in refs]
            if len({ticket(row['ticket']) for row in found}) == 1:
                return next((row for row in found if row['status'] != 'blocked'), found[0])
            if found:
                break
    listed = '\n'.join(f"row {row['id']} {row['ticket']} {row['stage']} {row['status']}" for row in rows[:20])
    raise ValueError(f'Which open ledger row waits for 「{card.partition(chr(10))[0][3:]}」? End with DECIDE: row N, '
                     f'or DECIDE: row none when no work waits for it.\n{listed}')


def hold(workspace):
    """A lock no other process has: its name for the record, and the descriptor that keeps it."""
    directory = lat_ask.shared(workspace) / 'decisions'
    directory.mkdir(parents=True, exist_ok=True)
    name = secrets.token_hex(8)
    fd = os.open(directory / f'.vote-{name}.lock', os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    return name, fd


def publish(record, card, row):
    """Record the card and block its row. A question for the advisors stays off the board until they voted."""
    workspace, sid, number = Path(record['workspace']), record['session_id'], record.get('round', 1)
    help_kind = not has_options(card)
    extra = '- subject: none\n' + ('- kind: help\n- tried: 見卡片內文\n' if help_kind else '')
    extra += f'- label-card: {identity(card)}\n'
    waits, root = '未指定', None
    if row:
        waits = f"row {row['id']}"
        if row['status'] == 'blocked':
            extra += f"- also-blocks: {row['id']}\n"  # Another question holds it: `ledger unblock` checks both.
        else:
            root = row['id']
    if user_only(card) or lat_ask.keyword_backstop('other', card, lat_ask.subjects()):
        return lat_ask.save(workspace, sid, card, waits, extra=extra, row=root, round_number=number)
    name, fd = hold(workspace)
    try:
        key = lat_ask.save(workspace, sid, card, waits, advisor='voting', extra=extra + f'- vote-lock: {name}\n',
                           row=root, round_number=number)
    except BaseException:
        os.close(fd)
        (lat_ask.shared(workspace) / 'decisions' / f'.vote-{name}.lock').unlink(missing_ok=True)
        raise
    votes[key] = fd
    return key


def label(record, message, summary):
    """Publish the questions of a reply that ends in `DECIDE:`. Returns why the turn is held, or None."""
    workspace, sid = Path(record['workspace']), record['session_id']
    unnamed = [key for key in lat_ask.pending(workspace, sid) if key not in record.get('announced', {})]
    if unnamed:  # `L ask` already published it this turn; a second card would ask the same thing twice.
        return (f"{', '.join(unnamed)} is already published and waits for the user. If it is this question, end with "
                f"DECIDE: {', '.join(f'{key} r1' for key in unnamed)}. Announce it that way before asking another.")
    try:
        cards = drafts(message)
    except ValueError as error:
        return f'{error}\n{FORM}'
    if not cards:
        return FORM
    before = [asked_before(workspace, sid, card) for card in cards]
    for key, data in before:
        if data.get('status') == 'advisor-resolved':
            return (f"The advisors already settled this as {key}: {data.get('choice')}. Carry that out instead of asking "
                    f'again, or put it to the user with ask --reopen {key}.')
    try:
        for card, (key, _) in zip(cards, before):  # Find every row before the first card is recorded.
            key or row_for(record, card, message, summary)
        for card, (key, _) in zip(cards, before):
            made.append(key or publish(record, card, row_for(record, card, message, summary)))
    except (ValueError, OSError) as error:
        return str(error)


def announced(message):
    """The reply as the board files it: its last line names the cards, so the board ties them to it."""
    lines = message.rstrip().splitlines()
    return '\n'.join([*lines[:-1], 'DECIDE: ' + ', '.join(f'{key} r1' for key in made)])


def note():
    """What the user reads under the reply."""
    asked = [key for key in made if key not in votes]
    return '；'.join(filter(None, [
        'LAT 已建卡：' + '、'.join(asked) if asked else '',
        'LAT 已建卡並交參謀投票，需要你決定才會出現在看板：' + '、'.join(votes) if votes else '']))


def start_votes(record):
    """Hand each vote lock to a process that outlives this hook."""
    workspace, sid = record['workspace'], record['session_id']
    for key, fd in votes.items():
        try:
            subprocess.Popen([sys.executable, Path(__file__).with_name('lat.py'), 'card-vote', key,
                              '--workspace', workspace, '--session-id', sid, '--round', str(record.get('round', 1))],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             cwd=workspace, start_new_session=True, pass_fds=[fd])
        except OSError as error:
            print(f'LAT vote on {key} did not start: {error}', file=sys.stderr)
        finally:
            os.close(fd)
    sweep(Path(workspace), sid)  # A vote that could not start leaves its lock free.


def stored(text):
    return lat_ask.json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])


def conclude(path, status, advisor, card, extra='', history=''):
    """End the vote in the record, unless something else ended it first."""
    with lat_ask.locked(path):
        text = path.read_text()
        if not lat_ask.voting(lat_ask.fields(text)):
            return False
        header, _, rest = text.partition('\n## Card\n\n    ')
        header = header.replace('- status: pending\n- advisor: voting\n', f'- status: {status}\n- advisor: {advisor}\n', 1)
        lat_ask.replace(path, f'{header}{extra}\n## Card\n\n    {lat_ask.json.dumps(card, ensure_ascii=False)}\n'
                              f'{rest.partition(chr(10))[2]}{history}')
        return True


def to_user(workspace, sid, key, ballots=(), history=''):
    """Put a card on the board. The record changes last, so a sweep finishes a half-done publication."""
    path = lat_ask.decision(workspace, key)
    text = path.read_text()
    if not lat_ask.voting(lat_ask.fields(text)):
        return
    original = stored(text)
    card = lat_ask.with_reasons(original, ballots)
    title, body, _ = lat_ask.parse(card)
    lat_ask.publish(workspace, sid, key, title, body)
    conclude(path, 'pending', 'needs-human', card, history=history + '\n## Original\n\n    '
             + lat_ask.json.dumps(original, ensure_ascii=False) + '\n')


def sweep(workspace, sid):
    """Give the user every card whose vote process is gone, e.g. after a reboot."""
    for key, data in list(lat_ask.records(workspace, sid)):
        if not lat_ask.voting(data):
            continue
        path = lat_ask.shared(workspace) / 'decisions' / f".vote-{data.get('vote-lock', 'lost')}.lock"
        with path.open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            to_user(workspace, sid, key, history='\n## Ballots\n- the vote process ended without a result\n')
            path.unlink(missing_ok=True)


def wake(sid, text):
    import lat_watch
    owner = lat_watch.name(lat_ask.controller(sid)[0])
    lat_watch.command('hcom', 'send', '@' + owner, '--intent', 'inform', '--from', 'lat-ask', '--name', owner, '--', text)


def settle(args, choice, ballots, extra, history):
    """Record what the advisors decided, release the row and tell the controller, whose turn is long over."""
    import lat_ledger
    workspace, sid, key = args.workspace, args.session_id, args.id
    path = lat_ask.decision(workspace, key)
    text = path.read_text()
    card, data = stored(text), lat_ask.fields(text)
    decided = f'{choice} {lat_ask.parse(card)[2].get(choice, "")}'.strip()
    verdict, opinions = lat_ask.ballots(ballots, choice)
    if not conclude(path, 'advisor-resolved', 'resolved', card,
                    f'{extra}- authority: LAT 2 other\n- settled-by: {verdict}\n- choice: {decided}\n',
                    history + '\n## 參謀意見\n\n' + ''.join(f'- {who}，{model}：{reason}\n'
                                                       for who, model, _, reason in opinions)):
        return
    row, released = data.get('blocked-row') or data.get('also-blocks'), ''
    if row:
        try:
            lat_ledger.release_question(workspace, sid, int(row))
            released = f' Row {row} is released.'
        except (OSError, ValueError) as error:
            released = f' Row {row} is still blocked: {error}.'
    try:
        wake(sid, f"{key} 「{data['question']}」: the advisors settled it ({verdict}): {decided}.{released} Carry it out now.")
    except (OSError, ValueError) as error:
        print(f'{key}: controller not reached, so the user gets the question: {error}', file=sys.stderr)
        lat_ask.reopen(workspace, sid, key, args.round)


def card_vote(args):
    """One card's vote, in its own process."""
    from lat_ask_votes import consult
    workspace, sid, key = args.workspace, args.session_id, args.id
    text = lat_ask.decision(workspace, key).read_text()
    if not lat_ask.voting(lat_ask.fields(text)):
        return
    card, extra = stored(text), ''
    try:
        rules = lat_ask.subjects()
        grant = grants.active(grants.read(grants.file(workspace, sid, args.round)))
        context = dict(card=card, category='other', authority=None, direct_ticket=False, grant=grant)
        choice, ballots, history = consult(context, lat_ask.parse(card)[2], bool(grant), rules)
        if grant:
            extra = f"- grant: r{args.round} v{grant['version']}\n"
        if rules != lat_ask.subjects() or grant != grants.active(grants.read(grants.file(workspace, sid, args.round))):
            choice = 'human'
    except Exception as error:  # noqa: BLE001 - a failed vote still has to reach the user
        choice, ballots, history = 'human', [], f'\n## Ballots\n- vote failed: {type(error).__name__}\n'
    if choice == 'human':
        to_user(workspace, sid, key, ballots, history)
    else:
        settle(args, choice, ballots, extra, history)
    if name := lat_ask.fields(text).get('vote-lock'):
        (lat_ask.shared(workspace) / 'decisions' / f'.vote-{name}.lock').unlink(missing_ok=True)


def register(groups):
    vote = groups.add_parser('card-vote', help='Started by the Stop hook: advisor votes on one question card')
    vote.add_argument('id')
    vote.add_argument('--workspace', type=Path, required=True)
    vote.add_argument('--session-id', required=True)
    vote.add_argument('--round', type=int, required=True)
    vote.set_defaults(func=card_vote)
