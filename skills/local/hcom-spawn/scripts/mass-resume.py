"""List LAT controllers stopped in a UTC window and optionally resume them."""
import argparse
from dataclasses import dataclass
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


def panel_bindings():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'lat/herdr-panel'))
    try:
        from bindings import plugin_directory

        path = plugin_directory('config') / 'bindings.json'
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


def controller_stops(name, start, end):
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
    stops = {}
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
                or not sid or not client or snapshot.get('parent_name')
                or snapshot.get('parent_session_id')):
            continue
        tag = snapshot.get('tag')
        display = f'{tag}-{base}' if tag else base
        record = json_file(state / 'lat2/sessions' / f'{client}-{sid}.json')
        if (record.get('version') != 2 or record.get('session_id') != sid
                or record.get('client') != client or record.get('agent') not in (base, display)):
            continue
        workspace = original_workspace(bindings.get(sid, {}), record, base, display)
        candidate = Stop(event['id'], base, sid, time, data.get('reason') or 'unknown',
                         workspace, skip_reason(record, snapshot))
        # A duplicate stop of the same session produces a single recovery attempt.
        previous = stops.get((base, sid))
        if previous is None or candidate.event_id > previous.event_id:
            stops[(base, sid)] = candidate
    return sorted(stops.values(), key=lambda stop: (stop.time, stop.event_id))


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
        cli('herdr', 'pane', 'move', pane, '--workspace', stop.workspace, '--new-tab')
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError) as error:
        return False, f'resumed, but could not move to {stop.workspace} ({error})'
    return True, f'resumed and moved to {stop.workspace}'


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
        stops = controller_stops(args.name, args.start, args.end)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, OverflowError,
            AttributeError, argparse.ArgumentTypeError) as error:
        print(f'Cannot list stopped controllers: {error}', file=sys.stderr)
        return 1
    if not stops:
        print('No LAT controllers stopped in this window.')
        return 0
    print('Resume' if args.resume else 'Dry run')
    print('Controller\tHerdr workspace\tStopped at (UTC)\tReason\tRecovery')
    for stop in stops:
        time = stop.time.isoformat().replace('+00:00', 'Z')
        recovery = f'skipped ({stop.skip})' if stop.skip else 'pending live check'
        print(f'{stop.name}\t{stop.workspace or "unknown"}\t{time}\t{stop.reason}\t{recovery}')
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
