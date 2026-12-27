"""Stand-in for `hcom` in the vm tests.

`list --json` prints FAKE_HCOM_LIST (exit 1 when that file is missing); `send` is
appended to FAKE_EVENTS. `scope sync --source vm` checks the document against the claims
contract (ouob-tw/LoopAgentTeams-work#1123) and keeps its claims in claims.json next to
FAKE_EVENTS; a `hcom-mode` file there makes it fail, hang or be an hcom without `scope`."""
import datetime as dt
import json
import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
folder = Path(os.environ['FAKE_EVENTS']).parent


def scope():
    mode = folder / 'hcom-mode'
    mode = mode.read_text() if mode.exists() else ''
    if mode == 'hang':
        time.sleep(30)
    if mode == 'old':
        sys.exit("Error: Unknown command 'scope'")
    if args[1:] == ['--help']:
        return
    if mode == 'fail':
        sys.exit('hcom scope: disk full')
    if args[1:] != ['sync', '--source', 'vm']:
        sys.exit(f'hcom scope: invalid arguments {args}')
    document = json.loads(sys.stdin.read())
    current = dt.datetime.fromisoformat(os.environ['VM_NOW'])
    assert set(document) == {'version', 'entries', 'claims'}, document
    assert (document['version'], document['entries']) == (1, []), document
    for claim in document['claims']:
        assert set(claim) == {'id', 'agent', 'session_id', 'resource', 'host', 'purpose', 'until',
                              'ends_at'}, claim
        assert all(isinstance(claim[k], str) and claim[k] for k in ('id', 'agent', 'resource', 'purpose')), claim
        until = dt.datetime.fromisoformat(claim['until'].replace('Z', '+00:00'))
        assert current < until <= current + dt.timedelta(hours=24), claim
    path = folder / 'claims.json'
    tmp = path.with_suffix(f'.{os.getpid()}')
    tmp.write_text(json.dumps(document['claims']))
    tmp.replace(path)
    with open(folder / 'claim-syncs', 'a') as syncs:
        syncs.write('sync\n')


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
