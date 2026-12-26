"""Start the grant of a board automation run. The board's task prompt calls this path:
lat-unattended.py create --source board-task --evidence board-task:<run>."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from lat_session import CLIENTS, session_path

TASK_EVIDENCE = 'board-task:'
TASK_RUN_WINDOW = timedelta(minutes=60)


def board_log():
    """(path, the board's action log as JSON objects, oldest first); unreadable lines are left out."""
    from lat_preauth import board_writes_path
    path = board_writes_path().with_name('sent-log.jsonl')
    try:
        lines = path.read_text(encoding='utf-8', errors='replace').splitlines()
    except FileNotFoundError:
        lines = []
    items = []
    for line in lines:
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict):
            items.append(item)
    return path, items


def task_receipt(lat, evidence):
    """The claim of one run, shared by every worktree, including one since removed."""
    return lat / 'v2/task-runs' / hashlib.sha256(evidence.encode()).hexdigest()


def task_grant(lat, name, evidence):
    """The grant fields of the run `evidence` cites: the line the board logged for that run of an
    unattended automation task before it opened this controller. They must equal the latest save
    of the task by a signed-in device that is no test login, and the task file as it is now; the
    controller's HCOM name starts with the run's tag."""
    from lat_ask_grants import SCOPES, now
    if not evidence.startswith(TASK_EVIDENCE):
        raise ValueError(f"board-task evidence must be `{TASK_EVIDENCE}<run ID>` from the board's action log")
    if task_receipt(lat, evidence).exists():
        raise ValueError(f'{evidence} is already cited by an earlier version')
    wanted = evidence.removeprefix(TASK_EVIDENCE)
    path, items = board_log()
    run = next((item for item in reversed(items)
                if item.get('kind') == 'unattended-task-run' and item.get('id') == wanted), None)
    if run is None or 'testDevice' in run:
        raise ValueError(f'no board automation run {wanted} in {path}')
    saves = [item for item in items if item.get('kind') == 'automation-task-save'
             and item.get('taskId') == run.get('taskId')]
    save = saves[-1] if saves else None
    if save is None or save.get('id') != run.get('save') or 'testDevice' in save:
        raise ValueError(f'run {wanted} does not come from the latest board save of task '
                         f'{run.get("taskId")} by a signed-in device')
    fields = {key: run.get(key) for key in ('goal', 'done', 'scope', 'maxHours')}
    if save.get('unattended') != fields:
        raise ValueError(f'run {wanted} has another grant than the board save {save.get("id")}')
    task_path = path.parent / 'automation' / f'{run.get("taskId")}.json'
    try:
        task = json.loads(task_path.read_text(encoding='utf-8'))
        if isinstance(task, dict) and 'version' in task:
            if task['version'] != 2:
                raise ValueError('unsupported task file version')
            task = task['task']
        current = dict(task['agent']['unattended'], maxHours=-(-task['limitMinutes'] // 60))
    except (OSError, ValueError, KeyError, TypeError):
        raise ValueError(f'task file {task_path} has no readable unattended grant') from None
    if {key: current.get(key) for key in fields} != fields:
        raise ValueError(f'task file {task_path} changed after the board save {save.get("id")}')
    if not name.startswith(f'{run.get("tag")}-'):
        raise ValueError(f'run {wanted} opened an agent tagged {run.get("tag")}; this controller is {name}')
    try:
        started = datetime.fromisoformat(run['time'])
    except (KeyError, TypeError, ValueError):
        raise ValueError(f'board automation run {wanted} has no readable time') from None
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    if not timedelta(minutes=-1) <= now() - started <= TASK_RUN_WINDOW:
        raise ValueError(f'board automation run {wanted} started at {run["time"]}, not within '
                         f'{TASK_RUN_WINDOW.seconds // 60} minutes before now')
    hours = fields['maxHours']
    if not fields['goal'] or not fields['done'] or not isinstance(hours, int) or hours <= 0:
        raise ValueError('Invalid task settings')
    scope = fields['scope'] if isinstance(fields['scope'], dict) else {}
    return dict(goal=fields['goal'], done=fields['done'],
                scope={key: scope.get(key) is True for key, _, _ in SCOPES.values()},
                stop=dict(quota=True, max_hours=hours))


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
        with lat_ask.locked(path):
            if json.loads(state.read_text()) != record or grants.read(path):
                raise ValueError('Session changed or this round already had a grant')
            shared = lat_ask.shared(workspace)
            version = dict(task_grant(shared, full_name(sid, record['agent']), evidence),
                           version=1, source='board-task', evidence=evidence,
                           started_at=grants.now().isoformat(), ended_at=None, end_reason=None)
            receipt = task_receipt(shared, evidence)
            receipt.parent.mkdir(parents=True, exist_ok=True)
            # Reserve the run across worktrees before publishing any authorization.
            with receipt.open('x') as claim:
                claim.write(str(path))
            grants.store(path, sid, record['round'], [version])
        print('已建立第 1 版無人授權')
        return
    raise ValueError('Run session activate first: this session has no active LAT controller')


if len(sys.argv) != 6 or sys.argv[1:5] != ['create', '--source', 'board-task', '--evidence']:
    sys.exit(f'usage: {__doc__}')
try:
    board_task(sys.argv[5])
except (OSError, KeyError, TypeError, ValueError) as error:
    sys.exit(f'lat-unattended: {error}')
