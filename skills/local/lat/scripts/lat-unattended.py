"""The board issues the original grant command after activating /lat."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

from _legacy import forward
from lat_session import CLIENTS, session_path


def full_name(sid, agent):
    """Session records and board bindings keep HCOM's short name (questions files are named by
    it); a board task run checks the full name of its tagged launch, `<tag>-<name>`. Take it from
    the HCOM entry of this session, not from the caller's environment."""
    try:
        listed = json.loads(subprocess.run(['hcom', 'list', '--json'], text=True, capture_output=True,
                                           timeout=30, check=True).stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise ValueError(f'Cannot read the HCOM list: {error}') from None
    names = [item['name'] for item in listed if isinstance(item, dict) and isinstance(item.get('name'), str)
             and item.get('session_id') == sid and agent in (item['name'], item.get('base_name'))]
    if len(names) != 1:
        raise ValueError(f'HCOM lists no single agent {agent} for session {sid}')
    return names[0]


def board_task(evidence):
    import lat_ask
    import lat_ask_grants as grants

    for client in ('claude', 'codex'):
        sid = os.environ.get(CLIENTS[client])
        if not sid:
            continue
        state = session_path(client, sid)
        if not state.exists():
            continue
        record = json.loads(state.read_text())
        if record.get('status') != 'active':
            continue
        if (record['version'], record['client'], record['session_id']) != (2, client, sid):
            raise ValueError('Invalid controller identity')
        workspace = Path(record['workspace'])
        if workspace != Path.cwd() or record['agent'] != os.environ.get('HCOM_INSTANCE_NAME'):
            raise ValueError('Run the board command from the active controller and workspace')
        path = grants.file(workspace, sid, record['round'])
        # Reuse the signed-in save, run, task file, tag and freshness checks.
        legacy = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                                    'lat-legacy/scripts/lat-unattended.py'))
        with lat_ask.locked(path):
            if json.loads(state.read_text()) != record or grants.read(path):
                raise ValueError('Session changed or this round already had a grant')
            shared = lat_ask.shared(workspace)
            fields, problem = legacy['board_task_grant'](
                shared, dict(hcom_name=full_name(sid, record['agent'])), [], evidence)
            if problem:
                raise ValueError(problem)
            hours = fields.pop('max_hours')
            if not fields['goal'] or not fields['done'] or not isinstance(hours, int) or hours <= 0:
                raise ValueError('Invalid task settings')
            version = dict(fields, version=1, source='board-task', evidence=evidence,
                           stop=dict(quota=True, max_hours=hours), started_at=grants.now().isoformat(),
                           ended_at=None, end_reason=None)
            receipt = legacy['task_receipt'](shared, evidence)
            receipt.parent.mkdir(parents=True, exist_ok=True)
            # Reserve the run across worktrees before publishing any authorization.
            with receipt.open('x') as claim:
                claim.write(str(path))
            grants.store(path, sid, record['round'], [version])
        print('已建立第 1 版無人授權')
        return
    forward(__file__)


if len(sys.argv) == 6 and sys.argv[1:5] == ['create', '--source', 'board-task', '--evidence']:
    try:
        board_task(sys.argv[5])
    except (OSError, KeyError, TypeError, ValueError) as error:
        sys.exit(f'lat-unattended: {error}')
else:
    forward(__file__)
