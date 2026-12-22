"""Run separately while a waiting Claude controller needs prompt-cache warming."""
import argparse
from datetime import datetime
import os
from pathlib import Path
import time
from zoneinfo import ZoneInfo

from lat_watch import bind_owner, caller, inject, locked, name, paused, read, ready, roster, sessions, terminal, wait_path, write


def warm(record):
    owner = name(record['agent'])
    root = Path(record['workspace']) / '.lat/v2/watch'
    now = time.time()
    if 1 <= datetime.fromtimestamp(now, ZoneInfo('Asia/Taipei')).hour < 9 or owner in paused(record):
        return
    agents = roster()
    bind_owner(agents, record)
    info = agents.get(owner, {})
    if (info.get('tool') != 'claude' or info.get('status') != 'listening'
            or info.get('session_id') != record['session_id']):
        return
    base = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state'))
    usage = Path(os.environ.get('LAT_USAGE_DIR', base / 'lat/usage'))
    path = wait_path(root, info)
    sent = root / owner / 'keepalive.json'
    with locked(path):
        wait = read(path)
        if (not wait.get('active') or wait.get('ledger') != record['ledger']
                or now - wait['declared_at'] >= 10800
                or now >= min(wait.get('due_at', float('inf')), wait.get('deadline', float('inf')))):
            return
        cache = read(usage / f"{info['session_id']}.json").get('prompt_cache') or {}
        expiry = cache.get('expires_at')
        if (cache.get('warm') is not True or not isinstance(expiry, (int, float))
                or not now < expiry <= now + 600 or read(sent).get('expires_at') == expiry):
            return
        term, issue = terminal(caller(agents, owner), info)
        if ready(term) and not issue:
            inject(root, caller(agents, owner), owner, info, now, 'cache-keepalive',
                   '[lat-watch] Prompt cache keep-alive. If still waiting, leave the wait in place.')
            write(sent, dict(expires_at=expiry))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', required=True, type=Path)
    parser.add_argument('--orchestrator', required=True)
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    while record := next((r for r in sessions(args.workspace.resolve()) if r['agent'] == args.orchestrator), None):
        try:
            warm(record)
        except (ValueError, OSError) as error:
            print(error)
        if args.once:
            break
        time.sleep(60)
