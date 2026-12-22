"""Recover existing questions left unpublished or undelivered by an interrupted controller."""

import fcntl
import json
import sys

import lat_ask


def to_board(workspace, sid, key):
    """Finish a card whose record says `advisor: publishing`: block its row, then list it. Safe to repeat."""
    import lat_ledger
    path = lat_ask.decision(workspace, key)
    text = path.read_text()
    data = lat_ask.fields(text)
    if (data.get('status'), data.get('advisor')) != ('pending', 'publishing'):
        return  # Another process finished it.
    card = json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
    title, body, _ = lat_ask.parse(card)
    ledger = lat_ledger.current(workspace, sid)
    row = lat_ask.associated_row(data, ledger.stem.rsplit('-r', 1)[1]) if ledger else None
    share = 'label-card' in data
    block = lat_ask.needs_block(workspace, sid, row, key, share=share)
    lat_ask.finish_pending(workspace, sid, key, title, body, row if block else None, share=share)
    lat_ask.set_advisor(path, 'publishing', 'needs-human')


def recover_cards(workspace, sid):
    """Complete publication and recover old label cards interrupted before reaching the user."""
    for key, data in list(lat_ask.records(workspace, sid)):
        status, advisor = data.get('status'), data.get('advisor')
        if status == 'pending' and advisor == 'publishing':
            to_board(workspace, sid, key)
        elif 'label-card' in data and (lat_ask.voting(data) or status == 'advisor-resolved' and 'delivery' in data):
            path = lat_ask.shared(workspace) / 'decisions' / f".vote-{data.get('vote-lock', 'lost')}.lock"
            with path.open('a') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                if lat_ask.set_advisor(lat_ask.decision(workspace, key), 'voting', 'publishing'):
                    to_board(workspace, sid, key)
                else:
                    deliver(workspace, sid, key)
                path.unlink(missing_ok=True)


def wake(sid, text):
    import lat_watch
    from lat_session import CLIENTS, session_path
    known, sid = lat_ask.controller(sid)
    client = next((c for c in CLIENTS if lat_watch.read(session_path(c, sid)).get('agent') == known), None)
    owner = lat_watch.address(client, sid, known)
    lat_watch.command('hcom', 'send', '@' + owner, '--intent', 'inform', '--from', 'lat-ask', '--name', owner, '--', text)


def deliver(workspace, sid, key):
    """Release the row of a settled card and tell the controller, whose turn is long over."""
    import lat_ledger
    path = lat_ask.decision(workspace, key)
    data = lat_ask.fields(path.read_text())
    if data.get('status') != 'advisor-resolved' or 'delivery' not in data:
        return
    row, released = data.get('blocked-row'), ''
    if row:
        try:
            lat_ledger.release_question(workspace, sid, int(row))
            released = f' Row {row} is released.'
        except (OSError, ValueError) as error:
            released = f' Row {row} is still blocked: {error}.'
    try:
        with lat_ask.locked(path):  # `ask --reopen` waits, so it never crosses an order to carry the choice out.
            text = path.read_text()
            if lat_ask.fields(text).get('status') != 'advisor-resolved':
                return
            # Sent twice when this process stops before the next line; never lost.
            wake(sid, f"{key} 「{data['question']}」: the advisors settled it ({data['settled-by']}): {data['choice']}."
                      f'{released} Carry it out now.')
    except (OSError, ValueError) as error:
        print(f'{key}: controller not reached, so the user gets the question: {error}', file=sys.stderr)
        return lat_ask.reopen(workspace, sid, key, int(data['delivery'][1:]))
    with lat_ask.locked(path):
        lat_ask.replace(path, path.read_text().replace(f"- delivery: {data['delivery']}\n", '', 1))
