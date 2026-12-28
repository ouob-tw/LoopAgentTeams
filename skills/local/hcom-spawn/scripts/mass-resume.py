"""List LAT controllers stopped in a UTC window and optionally resume them.

A controller is its client and session ID. HCOM can give a resumed session another name and give a
name to another session, so names only label rows and address HCOM commands.
"""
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

import workspace

CLIENTS = {'claude': 'claude', 'codex': 'codex', 'antigravity': 'agy'}
IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')
AGY_TRANSCRIPT = re.compile(r'/brain/([A-Za-z0-9_-]+)/\.system_generated/logs/transcript_full\.jsonl$')
STOP_EVENTS = ('events', '--type', 'life', '--action', 'stopped', '--full')
EVENT_LIMIT = 10_000


@dataclass(frozen=True)
class Stop:
    event_id: int
    name: str
    session_id: str | None
    time: datetime
    reason: str
    workspace: str | None
    skip: str | None
    resumed: datetime | None = None
    confirmed: str | None = None
    client: str | None = None
    later_name: str | None = None
    command: str = '-'


def cli(*args, timeout=30, env=None):
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=True,
                            env=env)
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


def identity(record):
    """Return the client and session of an HCOM row or stop snapshot; either can be None."""
    return CLIENTS.get(record.get('tool')), session_id(record)


def original_workspace(binding, record, name):
    if not isinstance(binding, dict):
        print(f'Warning: invalid Herdr workspace binding for {name}', file=sys.stderr)
        return None
    workspace = binding.get('herdr_workspace')
    if (binding.get('session_id') == record['session_id'] and binding.get('client') == record['client']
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


def session_starts(name, stops):
    """Return the first start of each stopped session after its stop, under any HCOM name."""
    found = []
    for index in range(0, len(stops), 100):  # SQLite limits the terms of one compound SELECT.
        first = ' UNION ALL '.join(
            f"SELECT MIN(id) FROM events WHERE type = 'status' AND id > {stop.event_id} "
            f"AND json_extract(data, '$.context') = 'start' "
            f"AND json_extract(data, '$.session') = '{stop.session_id}'"
            for stop in stops[index:index + 100])
        lines = query_hcom(name, 'events', '--type', 'status', '--sql', f'id IN ({first})',
                           '--last', '100', '--full').splitlines()
        found += [json.loads(line) for line in lines]
    return found


def resumed_note(stop):
    return f'already resumed at {shown(stop.resumed)}' + (f' as {stop.later_name}' if stop.later_name else '')


def mark_resumed(name, *groups):
    """Order each group by stop time and note the first start after each stop."""
    starts = session_starts(name, [stop for group in groups for stop in group if stop.session_id])

    def marked(stop):
        found = [event for event in starts
                 if event['data']['session'] == stop.session_id and event['id'] > stop.event_id]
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
        client, sid = identity(snapshot)
        if (not isinstance(base, str) or not IDENTIFIER.fullmatch(base)
                or snapshot.get('parent_name') or snapshot.get('parent_session_id')):
            continue
        tag = snapshot.get('tag')
        reason = data.get('reason') or 'unknown'
        record = json_file(state / 'lat2/sessions' / f'{client}-{sid}.json') if sid and client else {}
        if (not record or record.get('version') != 2 or record.get('session_id') != sid
                or record.get('client') != client):
            if snapshot.get('tool') not in (None, 'adhoc'):
                notes = [f'uncertain: tagged {tag}, so another agent may have started it'] if tag else []
                newest(others, (client, sid) if sid else base,
                       Stop(event['id'], base, sid, time, reason, None, '; '.join(notes), client=client))
            continue
        workspace = original_workspace(bindings.get(sid, {}), record, base)
        newest(stops, (client, sid), Stop(event['id'], base, sid, time, reason, workspace,
                                        skip_reason(record, snapshot), client=client, confirmed=
                                        workspace and bindings[sid].get('pane_confirmed_at') or None))
    controllers, others = mark_resumed(name, stops.values(), others.values())
    return controllers, manual_commands(others, name)


def latest_stop(operator, name):
    """HCOM resumes the newest stop by name, including children and stops outside the window."""
    output = query_hcom(operator, *STOP_EVENTS, '--sql', f"instance = '{name}'", '--last', '1')
    if not output.strip():
        return None
    event = json.loads(output)
    if (event['instance'] != name or not isinstance(event['id'], int)
            or event['data']['action'] != 'stopped' or not isinstance(event['data'].get('snapshot'), dict)):
        raise ValueError('Unexpected stop record')
    return event


def stop_conflict(stop, event):
    """Return (safe to skip, reason) for a blocked resume, or None if the stop matches."""
    if not event:
        return False, 'stop record no longer available'
    if event['id'] != stop.event_id:
        return True, 'a newer stop exists'
    snapshot = event['data']['snapshot']
    if not snapshot.get('session_id'):
        return False, 'HCOM stop record has no session ID'
    if not stop.client or not stop.session_id or identity(snapshot) != (stop.client, stop.session_id):
        return False, 'cannot verify the client and session of the newest stop'
    return None


def live_conflict(stop, rows):
    if any(identity(row) == (stop.client, stop.session_id) for row in rows):
        return True, 'already running'
    if any(stop.name in (row['name'], row['base_name']) for row in rows):
        return False, 'another session now uses this HCOM name'
    return None


def manual_commands(stops, operator):
    if not stops:
        return []
    latest = {}
    for name in dict.fromkeys(s.name for s in stops):
        try:
            latest[name] = latest_stop(operator, name)
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
            continue
    # Take one roster snapshot after the history lookups. Recovery checks again just before launch.
    try:
        rows = instances(operator)
    except (OSError, subprocess.SubprocessError, ValueError):
        rows = None
    listed = []
    for stop in stops:
        if stop.name not in latest:
            note = 'cannot verify the newest stop'
        elif conflict := stop_conflict(stop, latest[stop.name]):
            note = conflict[1]
        elif rows is None:
            note = 'cannot verify running agents'
        elif conflict := live_conflict(stop, rows):
            note = conflict[1]
        else:
            listed.append(replace(stop, command=f'HCOM_WORKSPACE=current hcom r {stop.name} --go'))
            continue
        listed.append(replace(stop, skip='; '.join(filter(None, [stop.skip, note]))))
    return listed


def instances(name):
    rows = json.loads(query_hcom(name, 'list', '--json', timeout=5))
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError('Unexpected format from hcom list --json')
    for row in rows:
        # A tagged display name alone cannot establish that the base name is free.
        if isinstance(row.get('name'), str) and '-' not in row['name']:
            row.setdefault('base_name', row['name'])
        if not all(isinstance(row.get(key), str) and row[key] for key in ('name', 'base_name')):
            raise ValueError('Unexpected name from hcom list --json')
    return rows


def find_pane(stop, operator):
    deadline = time.monotonic() + 10
    while True:
        for row in instances(operator):
            if identity(row) != (stop.client, stop.session_id):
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

    # A controller can start while the event lookup is in flight.
    event = latest_stop(operator, stop.name)
    conflict = stop_conflict(stop, event) or live_conflict(stop, instances(operator))
    if conflict:
        success, note = conflict
        return success, f'skipped ({note})' if success else f'not resumed ({note})'
    snapshot = event['data']['snapshot']
    former, label = workspace.former_place(stop.session_id, snapshot['tool'], stop.name,
                                          snapshot.get('tag'))
    # Older LAT controllers can have a pane binding without a board record.
    move_to = (stop.workspace if not former and os.environ.get('HCOM_WORKSPACE') != 'current'
               else None)
    command, env, destination = workspace.resume_place(['hcom', 'r', stop.name, '--go'],
                                                       snapshot.get('directory'), former,
                                                       by_project=not move_to)
    if operator:
        command.extend(('--name', operator))
    try:
        cli(*command, env=env)
    except (OSError, subprocess.SubprocessError) as error:
        return False, f'resume failed ({error})'

    pane = None
    if move_to or (env is not None and (label or destination)):
        try:
            pane = find_pane(stop, operator)
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            workspace.say(f'could not locate {stop.name} in Herdr ({error})')
    if not move_to:
        workspace.restore_tab(label, pane, env)
        if destination and (not pane or workspace.pane_workspace(pane) != destination['workspace_id']):
            return True, f"resumed, but could not verify workspace {destination['workspace_id']}"
        return True, 'resumed' if former or destination else 'resumed (original workspace unknown)'

    try:
        if not pane:
            raise ValueError('new Herdr pane could not be verified')
        try:
            before = panel().resolve_session_binding(stop.session_id)
        except (ImportError, ValueError):
            before = None
        output = cli('herdr', 'pane', 'move', pane, '--workspace', move_to, '--new-tab', env=env)
        result = json.loads(output)['result']['move_result']
        moved = result['pane']
        session = (moved.get('agent_session') or {}).get('value')
        if (result['previous_pane_id'] != pane or session not in (None, stop.session_id)
                or moved.get('agent') not in (None, stop.client)):
            raise ValueError('Herdr answered for another pane or session')
        if moved['workspace_id'] != move_to:
            raise ValueError(f"Herdr left the pane in {moved['workspace_id']}")
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError, KeyError, TypeError) as error:
        workspace.restore_tab(label, pane, env)
        reason = (getattr(error, 'stderr', None) or getattr(error, 'stdout', None)
                  or str(error)).strip()
        return True, f'resumed, but could not move to {move_to} ({reason})'
    workspace.restore_tab(label, moved['pane_id'], env, tab=moved.get('tab_id'))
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
        print(f'{stop.name}\t{shown(stop.time)}\t{stop.reason}\t{stop.command}\t{"; ".join(notes)}')


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0], allow_abbrev=False)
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
