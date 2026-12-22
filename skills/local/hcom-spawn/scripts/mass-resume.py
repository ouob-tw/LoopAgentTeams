"""List LAT controllers stopped in a UTC window and optionally resume them."""
import argparse
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

CLIENTS = {'claude': 'claude', 'codex': 'codex', 'antigravity': 'agy'}
IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')
AGY_TRANSCRIPT = re.compile(r'/brain/([A-Za-z0-9_-]+)/\.system_generated/logs/transcript_full\.jsonl$')
STOP_EVENTS = ('events', '--type', 'life', '--action', 'stopped', '--full')
START_EVENTS = ('events', '--type', 'life', '--action', 'created', '--action', 'ready', '--action', 'started')
EVENT_LIMIT = 10_000


@dataclass(frozen=True)
class Stop:
    event_id: int
    name: str
    session_id: str
    time: datetime
    reason: str
    workspace: str | None
    skip: str | None
    resumed: datetime | None = None
    confirmed: str | None = None
    client: str | None = None
    later_name: str | None = None


def cli(*args, timeout=30):
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=True)
    return result.stdout


def query_hcom(name, *args, timeout=30):
    identity = ('--name', name) if name else ()
    return cli('hcom', *args, *identity, timeout=timeout)


def utc(text):
    try:
        value = datetime.fromisoformat(text)
        if value.utcoffset() == timedelta():
            return value.astimezone(timezone.utc)
    except (TypeError, ValueError):
        pass
    raise argparse.ArgumentTypeError('Use an ISO 8601 UTC timestamp ending in Z or +00:00')


def json_file(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def panel():
    folder = str(Path(__file__).resolve().parents[2] / 'lat/herdr-panel')
    if folder not in sys.path:
        sys.path.insert(0, folder)
    import bindings
    return bindings


def panel_bindings():
    try:
        path = panel().plugin_directory('config') / 'bindings.json'
        payload = json.loads(path.read_text())
        if (not isinstance(payload, dict) or payload.get('version') != 2
                or not isinstance(payload.get('bindings'), dict)):
            raise ValueError('invalid bindings file format')
        return payload['bindings']
    except FileNotFoundError:
        return {}
    except (ImportError, OSError, ValueError) as error:
        print(f'Warning: cannot read Herdr workspace bindings ({error})', file=sys.stderr)
        return {}


def session_id(record):
    sid = record.get('session_id')
    # HCOM can know an Antigravity transcript without recording its conversation ID.
    if not sid and record.get('tool') == 'antigravity':
        match = AGY_TRANSCRIPT.search(record.get('transcript_path') or '')
        sid = match[1] if match else None
    return sid if isinstance(sid, str) and IDENTIFIER.fullmatch(sid) else None


def original_workspace(binding, record, name, display_name):
    if not isinstance(binding, dict):
        print(f'Warning: invalid Herdr workspace binding for {name}', file=sys.stderr)
        return None
    workspace = binding.get('herdr_workspace')
    if (binding.get('session_id') == record['session_id'] and binding.get('client') == record['client']
            and binding.get('hcom_name') in (name, display_name)
            and binding.get('workspace') == record.get('workspace')
            and isinstance(workspace, str) and workspace):
        return workspace
    return None


def skip_reason(record, snapshot):
    if record.get('status') == 'inactive':
        if record.get('successor'):
            return 'LAT handover'
        if record.get('force_reason') == 'user-close':
            return 'LAT session closed'
        return 'LAT session deactivated'
    if not snapshot.get('session_id'):
        # A transcript-derived ID identifies the LAT controller. HCOM needs the ID in
        # its stopped snapshot to reclaim the same agent when resuming by name or UUID.
        return 'manual resume needed: HCOM stop record has no session ID'
    return None


def shown(time):
    return time.isoformat().replace('+00:00', 'Z')


def newest(stops, key, stop):
    # A duplicate stop produces a single entry.
    previous = stops.get(key)
    if previous is None or stop.event_id > previous.event_id:
        stops[key] = stop


def renamed_starts(name, stops):
    """Return the first status after each stop that another HCOM name reported for the same session."""
    found = []
    for index in range(0, len(stops), 100):  # SQLite limits the terms of one compound SELECT.
        first = ' UNION ALL '.join(
            f"SELECT MIN(id) FROM events WHERE type = 'status' AND id > {stop.event_id} AND instance <> "
            f"'{stop.name}' AND json_extract(data, '$.session') = '{stop.session_id}'"
            for stop in stops[index:index + 100])
        lines = query_hcom(name, 'events', '--type', 'status', '--sql', f'id IN ({first})',
                           '--last', '100', '--full').splitlines()
        found += [json.loads(line) for line in lines]
    return found


def resumed_note(stop):
    return f'already resumed at {shown(stop.resumed)}' + (f' as {stop.later_name}' if stop.later_name else '')


def mark_resumed(name, *groups):
    """Order each group by stop time and note the first start after each stop."""
    names = sorted({stop.name for group in groups for stop in group})
    renamed = renamed_starts(name, [stop for group in groups for stop in group if stop.session_id])
    starts = []
    if names:
        first = min(stop.event_id for group in groups for stop in group)
        quoted = ', '.join(f"'{item}'" for item in names)
        lines = query_hcom(name, *START_EVENTS, '--sql', f'id > {first} AND instance IN ({quoted})',
                           '--last', str(EVENT_LIMIT), '--full').splitlines()
        if len(lines) >= EVENT_LIMIT:
            print('Warning: HCOM reached the event limit, so some agents resumed after their stop may not '
                  'be marked. Use a shorter window.', file=sys.stderr)
        starts = [json.loads(line) for line in lines]

    def marked(stop):
        found = [event for event in starts if event['instance'] == stop.name and event['id'] > stop.event_id]
        found += [event for event in renamed if event['data']['session'] == stop.session_id
                  and event['instance'] != stop.name and event['id'] > stop.event_id]
        if not found:
            return stop
        first = min(found, key=lambda event: event['id'])
        return replace(stop, resumed=utc(first['ts']),
                       later_name=first['instance'] if first['instance'] != stop.name else None)

    return [[marked(stop) for stop in sorted(group, key=lambda stop: (stop.time, stop.event_id))]
            for group in groups]


def window_stops(name, start, end):
    """Return stopped controllers, other stopped agents without a LAT record that
    HCOM names no parent for."""
    # HCOM compares timestamp strings. Query whole seconds around the window, then
    # apply the exact UTC bounds to parsed timestamps (including microseconds).
    after = start.replace(tzinfo=None).isoformat(timespec='seconds')
    before = (end + timedelta(seconds=1)).replace(tzinfo=None).isoformat(timespec='seconds')
    lines = query_hcom(name, *STOP_EVENTS, '--after', after, '--before', before,
                       '--last', str(EVENT_LIMIT)).splitlines()
    if len(lines) >= EVENT_LIMIT:
        raise ValueError('HCOM reached the event limit. Use a shorter window.')
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    bindings = panel_bindings()
    stops, others = {}, {}
    for line in lines:
        event = json.loads(line)
        time = utc(event['ts'])
        if not start <= time < end:
            continue
        data = event['data']
        snapshot = data.get('snapshot') or {}
        base = event['instance']
        sid, client = session_id(snapshot), CLIENTS.get(snapshot.get('tool'))
        if (not isinstance(base, str) or not IDENTIFIER.fullmatch(base)
                or snapshot.get('parent_name') or snapshot.get('parent_session_id')):
            continue
        tag = snapshot.get('tag')
        display = f'{tag}-{base}' if tag else base
        reason = data.get('reason') or 'unknown'
        record = json_file(state / 'lat2/sessions' / f'{client}-{sid}.json') if sid and client else {}
        if (not record or record.get('version') != 2 or record.get('session_id') != sid
                or record.get('client') != client or record.get('agent') not in (base, display)):
            if snapshot.get('tool') not in (None, 'adhoc'):
                notes = [f'uncertain: tagged {tag}, so another agent may have started it'] if tag else []
                if not snapshot.get('session_id'):
                    notes.append('HCOM stop record has no session ID')
                newest(others, base, Stop(event['id'], base, sid, time, reason, None, '; '.join(notes)))
            continue
        workspace = original_workspace(bindings.get(sid, {}), record, base, display)
        newest(stops, (base, sid), Stop(event['id'], base, sid, time, reason, workspace,
                                        skip_reason(record, snapshot), client=client, confirmed=
                                        workspace and bindings[sid].get('pane_confirmed_at') or None))
    return mark_resumed(name, stops.values(), others.values())


def instances(name):
    rows = json.loads(query_hcom(name, 'list', '--json', timeout=5))
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not row.get('name')
                                        for row in rows):
        raise ValueError('Unexpected format from hcom list --json')
    return rows


def find_pane(stop, operator):
    deadline = time.monotonic() + 10
    while True:
        for row in instances(operator):
            if row.get('base_name', row['name']) != stop.name or session_id(row) != stop.session_id:
                continue
            context = row.get('launch_context') or {}
            pane = context.get('pane_id')
            if (context.get('terminal_preset_effective') == 'herdr'
                    and isinstance(pane, str) and pane and not pane.startswith('-')):
                return pane
        if time.monotonic() >= deadline:
            raise ValueError('new Herdr pane could not be verified')
        time.sleep(0.25)


def recover(stop, operator):
    if stop.skip:
        return True, f'skipped ({stop.skip})'
    if stop.later_name:
        return True, f'skipped (resumed later as {stop.later_name})'

    # Resuming by name uses HCOM's newest stopped snapshot. Verify it before launch
    # so an older stop in the requested window cannot select a new one.
    latest = query_hcom(operator, *STOP_EVENTS, '--sql', f"instance = '{stop.name}'", '--last', '1')
    if not latest.strip():
        return False, 'resume skipped (stop record no longer available)'
    if json.loads(latest)['id'] != stop.event_id:
        return True, 'skipped (a newer stop exists)'

    # A controller can start while the event lookup is in flight.
    if any(row.get('base_name', row['name']) == stop.name or session_id(row) == stop.session_id
           for row in instances(operator)):
        return True, 'skipped (already running)'
    try:
        query_hcom(operator, 'r', stop.name, '--go')
    except (OSError, subprocess.SubprocessError) as error:
        return False, f'resume failed ({error})'
    if not stop.workspace:
        return True, 'resumed (original workspace unknown)'

    try:
        pane = find_pane(stop, operator)
        try:
            before = panel().resolve_session_binding(stop.session_id)
        except (ImportError, ValueError):
            before = None
        output = cli('herdr', 'pane', 'move', pane, '--workspace', stop.workspace, '--new-tab')
        result = json.loads(output)['result']['move_result']
        moved = result['pane']
        session = (moved.get('agent_session') or {}).get('value')
        if (result['previous_pane_id'] != pane or session not in (None, stop.session_id)
                or moved.get('agent') not in (None, stop.client)):
            raise ValueError('Herdr answered for another pane or session')
        if moved['workspace_id'] != stop.workspace:
            raise ValueError(f"Herdr left the pane in {moved['workspace_id']}")
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError, KeyError, TypeError) as error:
        return False, f'resumed, but could not move to {stop.workspace} ({error})'
    try:
        # The pane has a new ID now. The next recovery reads it from the binding.
        outcome = panel().record_pane(stop.session_id, moved, expected=before, source=pane)
    except (ImportError, OSError, ValueError, KeyError, TypeError) as error:
        return False, f'resumed and moved to {stop.workspace}, but its binding was not updated ({error})'
    if outcome == 'missing':
        return False, f'resumed and moved to {stop.workspace}, but its binding no longer exists'
    note = '; its binding got a newer location meanwhile, which was kept' if outcome == 'kept' else ''
    return True, f'resumed and moved to {stop.workspace}{note}'


def print_others(others):
    if not others:
        return
    print('\nTop-level agents without a matching LAT session record (never resumed by this tool):')
    print('Agent\tStopped at (UTC)\tReason\tResume command\tNote')
    for stop in sorted(others, key=lambda stop: 'uncertain' in stop.skip):
        notes = [stop.skip] if stop.skip else []
        if stop.resumed:
            notes.append(resumed_note(stop))
        print(f'{stop.name}\t{shown(stop.time)}\t{stop.reason}\thcom r {stop.name} --go\t{"; ".join(notes)}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--from', dest='start', type=utc, required=True, help='inclusive UTC start')
    parser.add_argument('--to', dest='end', type=utc, required=True, help='exclusive UTC end')
    parser.add_argument('--resume', action='store_true', help='launch and move controllers from the listed stops')
    parser.add_argument('--name', default=os.environ.get('HCOM_INSTANCE_NAME'), help='caller’s HCOM name')
    args = parser.parse_args()
    if args.start >= args.end:
        parser.error('--from must be earlier than --to')
    try:
        stops, others = window_stops(args.name, args.start, args.end)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, OverflowError,
            AttributeError, argparse.ArgumentTypeError) as error:
        print(f'Cannot list stopped controllers: {error}', file=sys.stderr)
        return 1
    if not stops:
        print('No LAT controllers stopped in this window.')
        print_others(others)
        return 0
    print('Resume' if args.resume else 'Dry run')
    print('Controller\tHerdr workspace\tStopped at (UTC)\tReason\tRecovery\tPane last confirmed (UTC)')
    for stop in stops:
        recovery = f'skipped ({stop.skip})' if stop.skip else 'pending live check'
        if stop.resumed:
            recovery = (f'skipped ({stop.skip}); ' if stop.skip else '') + resumed_note(stop)
            if stop.workspace:
                recovery += ', so this workspace may not be the original'
        print(f'{stop.name}\t{stop.workspace or "unknown"}\t{shown(stop.time)}\t{stop.reason}\t{recovery}\t'
              f'{stop.confirmed or ("unconfirmed" if stop.workspace else "-")}')
    print_others(others)
    if not args.resume:
        return 0
    failed = False
    for stop in stops:
        try:
            success, status = recover(stop, args.name)
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError) as error:
            success, status = False, f'could not verify recovery ({error})'
        print(f'{stop.name}: {status}', flush=True)
        failed |= not success
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
