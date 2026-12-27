"""Stand-in for `hcom` in the vm tests.

`list --json` prints FAKE_HCOM_LIST (exit 1 when that file is missing); `send` is
appended to FAKE_EVENTS. `scope sync --source vm` checks the document against the claims
contract (ouob-tw/LoopAgentTeams-work#1123) and keeps its claims in claims.json next to
FAKE_EVENTS; a `hcom-mode` file there makes `scope` fail or be
unknown, or makes every call (`hang`) or one command (`hang-send`) hang."""
import datetime as dt
import json
import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
folder = Path(os.environ['FAKE_EVENTS']).parent


MODE = folder / 'hcom-mode'
MODE = MODE.read_text() if MODE.exists() else ''
# What hcom 0.7.31, the last one without `scope`, prints with exit 1 (captured 2026-12-27).
UNKNOWN_COMMAND = "Error: Unknown command 'scope'\nDid you mean: stop?"


def hang():
    """Leave a file that tells the test which call hangs, then do not answer."""
    (folder / f'hanging-{args[0]}').touch()
    time.sleep(30)


def check(claim, current):
    """Refuse what hcom refuses (SentClaim in its claims.rs), and an `until` already over."""
    assert set(claim) == {'id', 'agent', 'session_id', 'resource', 'host', 'purpose', 'until',
                          'ends_at'}, claim
    for key in ('id', 'agent', 'resource', 'until'):
        assert isinstance(claim[key], str) and claim[key].strip(), claim
    for key in ('session_id', 'host', 'purpose', 'ends_at'):
        assert claim[key] is None or isinstance(claim[key], str), claim
    times = [dt.datetime.fromisoformat(claim[key].replace('Z', '+00:00'))
             for key in ('until', 'ends_at') if claim[key] is not None]
    assert all(t.tzinfo for t in times), claim
    assert current < times[0] <= current + dt.timedelta(hours=24), claim


def scope():
    if MODE == 'fail':
        sys.exit('Error: disk full')
    if MODE == 'old':
        sys.exit(UNKNOWN_COMMAND)
    if args[1:] != ['sync', '--source', 'vm']:
        sys.exit(f'hcom scope: invalid arguments {args}')
    document = json.loads(sys.stdin.read())
    assert set(document) == {'version', 'entries', 'claims'}, document
    assert (document['version'], document['entries']) == (1, []), document
    for claim in document['claims']:
        check(claim, dt.datetime.fromisoformat(os.environ['VM_NOW']))
    path = folder / 'claims.json'
    tmp = path.with_suffix(f'.{os.getpid()}')
    tmp.write_text(json.dumps(document['claims']))
    tmp.replace(path)


if MODE == 'hang' or MODE == f'hang-{args[0]}':
    hang()
if args[:1] == ['list']:
    path = Path(os.environ['FAKE_HCOM_LIST'])
    if not path.exists():
        print('hcom: database unavailable', file=sys.stderr)
        sys.exit(1)
    print(path.read_text())
elif args[:1] == ['send']:
    # vm.py sends exactly: send @<name> --from vm --intent inform -- <text>
    if (len(args) != 8 or not args[1].startswith('@') or len(args[1]) < 2
            or args[2:7] != ['--from', 'vm', '--intent', 'inform', '--'] or not args[7].strip()):
        print(f'hcom send: invalid arguments {args}', file=sys.stderr)
        sys.exit(2)
    names = {a['name'] for a in json.loads(Path(os.environ['FAKE_HCOM_LIST']).read_text())} \
        if Path(os.environ['FAKE_HCOM_LIST']).exists() else set()
    if args[1][1:] not in names:
        print(f'hcom send: no agent matches {args[1]}', file=sys.stderr)
        sys.exit(1)
    with open(os.environ['FAKE_EVENTS'], 'a') as events:
        events.write(json.dumps(['hcom', *args]) + '\n')
elif args[:1] == ['scope']:
    scope()
else:
    sys.exit(2)
