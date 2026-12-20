#!/usr/bin/env python3
"""Codex/Claude LAT controller records, recovery and DECIDE checks (stdlib only)."""
import argparse
import copy
import difflib
from datetime import datetime, timezone
import fcntl
import hashlib
import http.client
import importlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import signal
import shlex
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lat_decision_status import (DELEGATED, PARKED, delegated_record_problems,
                                 exempt_basis_category, read_advisor_error, read_advisor_words,
                                 read_decision_action, read_decision_session, read_exempt_basis,
                                 read_decision_kind, read_decision_status,
                                 read_spec_consensus_error, read_tried)
from _lat_common import (full_hcom_name, reports_directory, run_cli, same_controller,
                         shared_lat_dir, watcher_process_matches, write_json_atomic)

SKILL_DIR = Path(__file__).resolve().parents[1]
GROUP_NAME = 'lat-codex-recovery'
# The controller reads its own session ID from the client environment.
SESSION_ENV = dict(codex='CODEX_THREAD_ID', claude='CLAUDE_CODE_SESSION_ID')
MATCHER = '^(compact|resume)$'
# Pre-rename installs used codex-lat-session.py; recognize them so install/uninstall migrate.
COMMAND_NAMES = ('lat-session.py', 'codex-lat-session.py')
WATCH_SCRIPT = SKILL_DIR / 'scripts/lat-watch.py'
AUTOCLEAN_SCRIPT = SKILL_DIR / 'scripts/lat-autoclean.py'
LEDGER_SCRIPT = SKILL_DIR / 'scripts/lat-ledger.py'
PREAUTH_SCRIPT = SKILL_DIR / 'scripts/lat-preauth.py'
UNATTENDED_SCRIPT = SKILL_DIR / 'scripts/lat-unattended.py'
LEDGER_TIMEOUT_SECONDS = 120
# Whole recovery prompt: Claude Code moves context over 10,000 characters to a file;
# Codex caps hook context near 2,500 tokens.
CONTEXT_LIMITS = dict(claude=9_800, codex=3_000)
LEDGER_HEADING = '\n\nWork ledger (authority for item state, times and evidence): '
HCOM_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')
# Older records stored 'completed' or 'cancelled'; all three mean the round ended.
ENDED = ('ended', 'completed', 'cancelled')
# A last line with one of these tags asks the user a recorded question. HELP is retired (#786):
# a turn ending with it is held, but reports already written with it still count as asked.
QUESTION_TAGS = ('DECIDE:', 'HELP:')
RETIRED_HELP = ('LAT 標籤檢查未通過：`HELP:` 標籤已取消，所有提問（包含求助題）的最後一行'
                '都以 `DECIDE:` 開頭。')
# A last line with one of these tags needs the controller's duty on record first.
DUTY_TAGS = QUESTION_TAGS + ('DONE:',)
DUTY_LIMIT = 40
REAP_TIMEOUT_SECONDS = 60
HOOK_EVENTS = ('SessionStart', 'Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse')
# Events whose LAT group runs only for these matchers; the others take no matcher. PostToolUse
# follows the file tools: Claude's Write/Edit/MultiEdit and Codex's apply_patch.
MATCHERS = dict(SessionStart=MATCHER, PreToolUse='Bash',
                PostToolUse='Write|Edit|MultiEdit|apply_patch')
# The files an apply_patch call adds, changes, moves or deletes, as its patch text names them.
PATCH_PATH = re.compile(r'^\*\*\* (?:Add File|Update File|Move to|Delete File): (.+)$',
                        re.MULTILINE)
# An unchecked Markdown checkbox: the close check reads acceptance items this way.
UNCHECKED_ITEM = re.compile(r'^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+\[ \][ \t]*(.*)$', re.MULTILINE)
# `<decision ID> r<N>` cited in a close comment.
CITED_DECISION = re.compile(r'(?<![0-9A-Za-z_.-])([A-Za-z0-9][A-Za-z0-9._-]*) r([1-9][0-9]*)'
                            r'(?![0-9A-Za-z_-])')
SHELL_OPERATORS = set(';&|()<>')
GH_TIMEOUT_SECONDS = 20
INLINE_REFERENCES = ('references/agents.md', 'references/task-cards.md')
QUESTION_HEADING = re.compile(r'^❓ \*\*([A-Za-z0-9_.-]+) r([0-9]+)\*\*', re.MULTILINE)
# Between questions the Stop hook shows; Claude Code drops blank lines, so a visible line.
QUESTION_SEPARATOR = '\n\n' + '─' * 20 + '\n\n'
# HCOM wakes an agent with a prompt holding only this marker; the message itself arrives in hook context.
HCOM_PROMPT = re.compile(r'(?:\s*<hcom>)+\s*')


def panel_module(name='bindings'):
    """Load only the panel capability needed by this hook path."""
    directory = SKILL_DIR / 'herdr-panel'
    if str(directory) not in sys.path:
        sys.path.insert(0, str(directory))
    return importlib.import_module(name)


def activate_command(client, workspace, progress, decisions, tasks, hcom_name):
    command = [
        'uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()),
        'activate', '--client', client, '--workspace', str(workspace),
        '--progress', str(progress), '--decisions', str(decisions), '--tasks', str(tasks),
    ]
    if hcom_name:
        command += ['--hcom-name', hcom_name]
    else:
        command += ['--hcom-name', '<主控-HCOM-名稱>']
    return shlex.join(command)


def bind_command(args, workspace, sid):
    return shlex.join([
        'uv', 'run', '--no-project', 'python',
        str(SKILL_DIR / 'herdr-panel/lat_panel.py'), 'bind',
        '--hcom-name', args.hcom_name, '--client', args.client,
        '--session-id', sid, '--workspace', str(workspace),
    ])


def session_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value):
        raise ValueError('A valid client session ID is required; do not infer a session ID')
    return value


def workspace_root(cwd):
    for path in (cwd, *cwd.parents):
        if (path / '.git').exists():
            return path
    raise ValueError('A Git worktree is required')


def hook_workspace(record, root):
    """The record's workspace when it is the same repository as the hook's checkout (a main
    checkout and its linked worktrees share one git common dir), else the checkout itself."""
    recorded = record.get('workspace')
    if recorded == str(root) or not isinstance(recorded, str):
        return str(root)
    def common(path):
        return Path(run_cli(['git', '-C', str(path), 'rev-parse', '--path-format=absolute',
                             '--git-common-dir'], timeout=10).strip()).resolve()
    try:
        same = common(recorded) == common(root)
    except (OSError, ValueError):
        same = False
    return recorded if same else str(root)


def read_json(path):
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError('Expected a JSON object')
    # Before the switch the canonical install held legacy rules and scripts.
    if (value.get('skill_dir') == str(Path.home() / '.agents/skills/lat')
            and SKILL_DIR == Path.home() / '.agents/skills/lat-legacy'):
        value['skill_dir'] = str(SKILL_DIR)
    return value


def current_bytes(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def legacy_record(record):
    return 'tasks_path' not in record and 'hcom_name' not in record


def dependencies(record, *, require_watcher=True):
    skill = Path(record['skill_dir'])
    files = [skill / 'SKILL.md', skill / 'references/agents.md',
             skill / 'references/task-cards.md', Path(record['progress_path'])]
    if require_watcher:
        files.append(skill / 'scripts/lat-watch.py')
    decisions = Path(record['decisions_path'])
    for path in [*files, decisions]:
        if not path.is_absolute():
            raise ValueError('Recovery paths must be absolute')
    for path in files:
        if not path.is_file():
            raise ValueError(f'Missing recovery file: {path}')
    if not decisions.is_dir():
        raise ValueError(f'Missing decisions directory: {decisions}')
    if require_watcher:
        tasks = Path(record['tasks_path'])
        if not tasks.is_absolute() or not tasks.is_dir():
            raise ValueError(f'Missing task-card directory: {tasks}')
        if not HCOM_NAME.fullmatch(record['hcom_name']):
            raise ValueError('A valid explicit --hcom-name is required')


def legacy_upgrade_command(record):
    return activate_command(
        record['client'], record['workspace'], record['progress_path'],
        record['decisions_path'], '<task-card-directory>', '<controller-HCOM-name>',
    )


def session_path(workspace, sid):
    """Records live in the main checkout's shared .lat; an older one in a worktree's own .lat
    is still found there, never moved."""
    path = shared_lat_dir(workspace) / 'sessions' / f'{sid}.json'
    legacy = Path(workspace) / '.lat/sessions' / f'{sid}.json'
    return legacy if not path.exists() and legacy.exists() else path


def index_path(sid):
    """The session's entry in the user-level index (#807), beside its reports: hooks whose start
    folder holds no record of the session find the workspace of its latest round here."""
    return reports_directory() / f'{sid}.workspace.json'


def write_index(record):
    """Point the session at this round's workspace; a new round replaces the entry."""
    path = index_path(record['session_id'])
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    write_json_atomic(path, {key: record[key] for key in ('session_id', 'client', 'workspace')},
                      mode=0o600)


def indexed_record(client, sid):
    """`(record path, workspace)` the session's index entry leads to, or None when the entry is
    missing or unreadable, or it or the record it leads to is not this client's controller
    record of this session: the hook then behaves as if there were no record."""
    try:
        entry = read_json(index_path(sid))
        workspace = entry.get('workspace')
        if (entry.get('session_id') != sid or entry.get('client') != client
                or not isinstance(workspace, str) or not Path(workspace).is_absolute()):
            return None
        path = session_path(workspace, sid)
        record = read_json(path)
    except (OSError, ValueError, TypeError):
        return None
    identity = dict(client=client, session_id=sid, role='orchestrator', workspace=workspace)
    if any(record.get(key) != value for key, value in identity.items()):
        return None
    return path, Path(workspace)


def start_folder_note(path, sid):
    """A line for activate when hooks from this shell's folder would not find the record."""
    cwd = Path.cwd()
    try:
        here = session_path(workspace_root(cwd.resolve(strict=True)), sid)
    except (OSError, ValueError):
        here = None
    if here == path:
        return None
    if here is not None and here.exists():
        # The hook takes the start folder's record first and never reaches the index.
        return (f'起始資料夾（{cwd}）的工作區已有本 session 的另一份紀錄（{here}）；'
                '從這裡觸發的 hook 會讀那份，不會找到本輪紀錄，請在本工作區內開對話。')
    return (f'起始資料夾（{cwd}）找不到這份紀錄；從這裡觸發的 hook 會改用使用者層級索引'
            f'（{index_path(sid)}）找到它。')


def watcher_paths(record):
    root = session_path(record['workspace'], record['session_id']).parent.parent / 'watch'
    sid = record['session_id']
    return root / f'{sid}.pid', root / f'{sid}.lock', root / f'{sid}.log'


def watcher_command(record):
    script = Path(record['skill_dir']) / 'scripts/lat-watch.py'
    return [
        'uv', 'run', '--no-project', 'python', str(script), 'run',
        '--workspace', record['workspace'], '--orchestrator', record['hcom_name'],
        '--tasks', record['tasks_path'], '--decisions', record['decisions_path'],
    ]


def read_pid(path):
    try:
        value = int(path.read_text())
    except (FileNotFoundError, ValueError):
        return None
    return value if value > 1 else None


def watcher_running(record, pid=None):
    pid_path, _, _ = watcher_paths(record)
    pid = pid or read_pid(pid_path)
    return watcher_process_matches(pid, watcher_command(record)[5:])


def _ensure_watcher_locked(record):
    pid_path, lock_path, log_path = watcher_paths(record)
    if watcher_running(record):
        return read_pid(pid_path)
    pid_path.unlink(missing_ok=True)
    with log_path.open('ab') as output:
        process = subprocess.Popen(
            watcher_command(record), cwd=record['workspace'], stdin=subprocess.DEVNULL,
            stdout=output, stderr=subprocess.STDOUT, start_new_session=True, close_fds=True,
        )
    write_json_atomic(pid_path, process.pid)
    return process.pid


def move_status_display(panel, binding, replaced):
    """Restore the pane this session was bound to before, then show counts on the new one."""
    if replaced and replaced.get('herdr_pane') and replaced['herdr_pane'] != binding['herdr_pane']:
        panel.clear_status_display(replaced)
    return panel.refresh_status_display(binding['questions_path'])


def refresh_binding(record):
    """Point the panel binding at the Herdr pane this process runs in; never raise.

    A resumed session runs in a new Herdr tab and pane, so the IDs bound at
    activate go stale. Without all three IDs the binding is left as it is.
    """
    herdr = [os.environ.get(f'HERDR_{name}_ID') for name in ('WORKSPACE', 'TAB', 'PANE')]
    if not all(herdr):
        return
    try:
        panel = panel_module()
        if panel.panel_enabled():
            binding, replaced, _ = panel.bind_controller(
                record['hcom_name'], record['client'], record['session_id'],
                record['workspace'], *herdr)
            move_status_display(panel, binding, replaced)
    except (OSError, ValueError):
        pass


def ensure_tab_label(hcom_name):
    """Label this Herdr tab `lat-<name after the last hyphen>`; never raise."""
    tab = os.environ.get('HERDR_TAB_ID')
    if not tab:
        return
    label = f'lat-{hcom_name.rsplit("-", 1)[-1]}'
    try:
        output = run_cli(['herdr', 'tab', 'get', tab], timeout=5)
        if json.loads(output)['result']['tab']['label'] == label:
            return
        run_cli(['herdr', 'tab', 'rename', tab, label], timeout=5)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        pass


def ensure_watcher(record, record_path, *, rebind=False):
    _, lock_path, _ = watcher_paths(record)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        latest = read_json(record_path)
        expected = dict(client=record['client'], session_id=record['session_id'],
                        role='orchestrator', workspace=record['workspace'], status='active')
        if any(key in latest and latest[key] != value for key, value in expected.items()):
            return None
        if any(key not in latest for key in expected):
            raise ValueError('Incomplete controller identity')
        dependencies(latest)
        pid = _ensure_watcher_locked(latest)
        # Under the lock deactivate also holds, so a stopped session is not bound or labeled.
        if rebind:
            refresh_binding(latest)
        ensure_tab_label(latest['hcom_name'])
        return pid


def process_group_exists(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False


def _stop_watcher_locked(record):
    pid_path, _, _ = watcher_paths(record)
    pid = read_pid(pid_path)
    if pid is None or not watcher_running(record, pid):
        pid_path.unlink(missing_ok=True)
        return
    try:
        pgid = os.getpgid(pid)
    except ProcessLookupError:
        pid_path.unlink(missing_ok=True)
        return
    if pgid != pid:
        raise ValueError(f'Watcher process group does not match pid {pid}; not stopping it')
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        pid_path.unlink(missing_ok=True)
        return
    deadline = time.monotonic() + 2
    while process_group_exists(pid) and time.monotonic() < deadline:
        time.sleep(0.05)
    if process_group_exists(pid):
        os.killpg(pid, signal.SIGKILL)
    pid_path.unlink(missing_ok=True)


def activate(args):
    workspace = args.workspace.resolve(strict=True)
    if workspace_root(workspace) != workspace:
        raise ValueError('--workspace must be the Git worktree root')
    sid = session_id(os.environ.get(SESSION_ENV[args.client]))
    command = activate_command(
        args.client, workspace, args.progress.resolve(), args.decisions.resolve(),
        args.tasks.resolve(), args.hcom_name,
    )
    if not args.hcom_name or not HCOM_NAME.fullmatch(args.hcom_name):
        raise ValueError(f'A valid explicit --hcom-name is required; rerun: {command}')
    # The wait check looks up waits/<name>.json, which lat-watch writes under the full name.
    watch = watch_module()
    agents = watch.list_hcom()
    args.hcom_name = watch.resolve_agent_name(agents, args.hcom_name, required=False)
    if args.hcom_name not in agents:
        raise ValueError(f'Unknown HCOM agent: {args.hcom_name}; '
                         f'HCOM lists: {", ".join(sorted(agents)) or "no agents"}. '
                         f'If this is your own dropped name: {reclaim_hint(args.hcom_name)}')
    duty = None
    if (args.duty_text is None) != (args.duty_expected is None):
        raise ValueError('--duty-text and --duty-expected go together; nothing activated')
    if args.duty_text is not None:
        duty = checked_duty(args.duty_text, args.duty_expected,
                            ('--duty-text', '--duty-expected'))
    record = dict(client=args.client, session_id=sid, role='orchestrator',
                  workspace=str(workspace), status='active', skill_dir=str(SKILL_DIR),
                  progress_path=str(args.progress.resolve(strict=True)),
                  decisions_path=str(args.decisions.resolve(strict=True)),
                  tasks_path=str(args.tasks.resolve(strict=True)), hcom_name=args.hcom_name)
    dependencies(record)
    fingerprint = watch_module().rule_fingerprint(SKILL_DIR)
    path = session_path(workspace, sid)
    original = current_bytes(path)
    new_round = True
    stale_watcher = None
    if path.exists():
        existing = read_json(path)
        if existing.get('status') in ENDED:
            identity = ('client', 'session_id', 'role', 'workspace')
            required = set(record) - {'tasks_path', 'hcom_name'} if legacy_record(existing) else set(record)
            if (any(existing.get(key) != record[key] for key in identity)
                    or not required.issubset(existing)):
                raise ValueError('Existing session record differs; do not reset or rebind it')
            paths = ('skill_dir', 'progress_path', 'decisions_path')
            if not legacy_record(existing):
                paths += ('tasks_path',)
                name = existing['hcom_name']
                if not isinstance(name, str) or not HCOM_NAME.fullmatch(name):
                    raise ValueError('Invalid finished controller name; do not reset or rebind it')
            if any(not isinstance(existing[key], str) or not Path(existing[key]).is_absolute()
                   for key in paths):
                raise ValueError('Invalid finished recovery paths; do not reset or rebind it')
            history = existing.get('history', [])
            if not isinstance(history, list) or any(not isinstance(item, dict) for item in history):
                raise ValueError('Invalid session history; do not reset or rebind it')
            record['history'] = [*history, {key: value for key, value in existing.items()
                                          if key != 'history'}]
        elif legacy_record(existing):
            expected = {key: value for key, value in record.items()
                        if key not in ('tasks_path', 'hcom_name')}
            if any(existing.get(key) != value for key, value in expected.items()):
                raise ValueError('Existing session record differs; do not reset or rebind it')
            record = dict(existing, tasks_path=record['tasks_path'], hcom_name=record['hcom_name'])
            new_round = False
        else:
            # A record from before activate resolved names holds the base name of the same controller.
            old_name = existing.get('hcom_name')
            upgrade = (isinstance(old_name, str) and old_name != record['hcom_name']
                       and record['hcom_name'].endswith(f'-{old_name}'))
            if any(existing.get(key) != value for key, value in record.items()
                   if not (upgrade and key == 'hcom_name')):
                raise ValueError('Existing session record differs; do not reset or rebind it')
            if upgrade:
                stale_watcher = existing
                record = dict(existing, hcom_name=record['hcom_name'])
            else:
                record = existing
            new_round = False
    launch_note = None
    if new_round:
        record['started_at_utc'] = datetime.now(timezone.utc).isoformat()
        if not record.get('history'):
            launch_note = board_launch_layer(path.parent.parent, record)
    record.setdefault('rule_fingerprint', fingerprint)
    panel = panel_module()
    try:
        enabled = panel.panel_enabled()
    except ValueError as error:
        raise ValueError(
            f'{error}；請修復 Herdr 後重新執行：{command}'
        ) from error
    round_number = len(record.get('history', [])) + 1
    if not record.get('ledger_path'):
        record['ledger_path'] = str(round_ledger(workspace, sid, round_number, args.hcom_name))
    write_json_atomic(path, record, expected=original)
    print(path)
    print(f'已開始第 {round_number} 輪')
    try:
        write_index(record)
    except (OSError, ValueError) as error:
        # The record is already active; hooks from inside the workspace still find it.
        print(f'使用者層級索引未寫入：{error}；起始資料夾不在本工作區的 hook 會找不到紀錄，'
              f'修復後重跑同一個 activate。')
    else:
        note = start_folder_note(path, sid)
        if note:
            print(note)
    if launch_note:
        print(launch_note)
    print(round_mode_line(path.parent.parent, sid, workspace, record))
    print(f'工作總表：{record["ledger_path"]}')
    if duty is None:
        print(f'看板職責：任務明確後執行（任務改變時再執行一次）：{duty_command(record)}')
    else:
        try:
            print(f'看板職責已登記：{write_duty(sid, *duty)}')
        except OSError as error:
            # The record is already active; finish activating and leave the duty to retry.
            print(f'看板職責未登記：{error}；請執行：{duty_command(record)}')
    if enabled:
        try:
            binding, replaced, legacy_ignored = panel.bind_controller(
                args.hcom_name, args.client, sid, workspace,
                os.environ.get('HERDR_WORKSPACE_ID'), os.environ.get('HERDR_TAB_ID'),
                os.environ.get('HERDR_PANE_ID'),
            )
        except (OSError, ValueError) as error:
            raise ValueError(
                f'自動綁定失敗：{error}；session 紀錄保持 active。'
                '請先補齊 HERDR_WORKSPACE_ID、HERDR_TAB_ID、HERDR_PANE_ID，'
                f'再手動執行：{bind_command(args, workspace, sid)}'
            ) from error
        print(json.dumps({
            'binding': binding,
            'replaced': replaced,
            'legacy_ignored': legacy_ignored,
        }, ensure_ascii=False))
        print(f'問題檔：{binding["questions_path"]}')
        display = move_status_display(panel, binding, replaced)
        if display['status'] == 'failed':
            print(f'側欄未更新：{display["reason"]}')
    else:
        print('面板未啟用，略過綁定')
    if stale_watcher:
        # It runs under the old name, so the full-name command would not match it.
        _, lock_path, _ = watcher_paths(stale_watcher)
        with lock_path.open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _stop_watcher_locked(stale_watcher)
    if ensure_watcher(record, path) is None:
        raise ValueError('Session was deactivated while starting its watcher')
    start_autoclean(workspace)


def unattended_module():
    spec = importlib.util.spec_from_file_location('lat_unattended', UNATTENDED_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def draft_command(workspace, goal=None, done=None):
    """The `lat-unattended draft` command; placeholders unless the goal and conditions are given."""
    head = (f'uv run --no-project python {shlex.quote(str(UNATTENDED_SCRIPT))} draft '
            f'--workspace {shlex.quote(str(workspace))}')
    if goal is None:
        return head + " --goal '<目標>' --done '<條件一>' [--done '<條件二>' …]"
    return head + f' --goal {shlex.quote(goal)}' + ''.join(
        f' --done {shlex.quote(item)}' for item in done)


def board_launch_layer(lat, record):
    """On a session's first round, the controller layer's mode the board's new-controller form
    chose for this controller (#656), written into `record`; a line to print when the board's log
    could not be read, else None."""
    try:
        found = unattended_module().board_launch_mode(lat, record['hcom_name'])
    except Exception as error:  # noqa: BLE001 - activate goes on; the mode line says what holds
        return f'看板新建紀錄讀不出（{error}），本輪模式照專案與全域設定'
    if found:
        mode, source = found
        record['unattended'] = dict(mode=mode, source=source)
    return None


def round_mode_line(lat, sid, workspace, record):
    """Whether this round runs unattended, as the three layers resolve it now, and the draft
    reminder while the round has no goal draft and no grant in effect."""
    try:
        module = unattended_module()
        result = module.snapshot(lat, sid)
    except Exception as error:  # noqa: BLE001 - a mode line must never stop activate
        return f'本輪模式：讀不出（{error}），視為人工確認'
    mode = result['settings']['mode']
    line = (f'本輪模式：{module.MODE_LABELS[mode["value"]]}'
            f'（來自{module.LAYER_LABELS[mode["layer"]]}）')
    if result['state'] == 'pending-goal':
        source = (record.get('unattended') or {}).get('source') if mode['layer'] == 'controller' else None
        evidence = f' --evidence {source}' if source else ''
        line += ('，尚待目標：派發前依使用者第一句話擬出目標與做完條件，以 '
                 f'`{UNATTENDED_SCRIPT} create --source settings-default{evidence}` 寫入第 1 版；'
                 '寫入前不算有效授權')
    if result['state'] != 'active' and draft_time(result['draft']) is None:
        line += ('\n目標草稿：還沒有。依使用者第一句話擬出目標與做完條件，執行 '
                 f'`{draft_command(workspace)}` 存成草稿，看板「開啟無人模式」表單從它預填'
                 '（草稿不是授權）')
    return line


def reclaim_hint(name):
    """The commands that take back a dropped HCOM name. `hcom start --as` refuses any directory
    but the one the name last used, which hcom's last `stopped` event for it records."""
    base = name.rsplit('-', 1)[-1]
    directory = stopped = None
    try:
        lines = run_cli(['hcom', 'events', '--type', 'life', '--agent', base,
                         '--action', 'stopped', '--full', '--last', '1'],
                        timeout=30).splitlines()
        event = json.loads(lines[-1]) if lines else {}
        directory = event['data']['snapshot']['directory']
        stopped = event['ts']
    except (ValueError, KeyError, TypeError, IndexError):
        pass
    start = f'hcom start --as {base}'
    if not isinstance(directory, str):
        return (f'run `{start}` from the directory this session started in '
                '(hcom has no record of the last one); then read the messages you missed '
                f'with `hcom events --type message --participant {base} --last 200`.')
    missed = f'hcom events --type message --after {stopped} --participant {base} --last 200'
    return (f'run `cd {shlex.quote(directory)} && {start}` (hcom only accepts the directory '
            f'the name last used), then read the messages you missed: `{missed}`.')


def identity_notice(record):
    """'' when the controller's HCOM name is listed; otherwise how to reclaim it."""
    name = record.get('hcom_name')
    if not name:
        return ''
    try:
        if name in watch_module().list_hcom():
            return ''
    except ValueError as exc:
        return f'HCOM identity check failed: {exc}\n\n'
    return f'HCOM identity {name} is gone; {reclaim_hint(name)}\n\n'


def ledger_module():
    spec = importlib.util.spec_from_file_location('lat_ledger', LEDGER_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def ledger_cli(*args):
    return subprocess.run([sys.executable, str(LEDGER_SCRIPT), *map(str, args)], text=True,
                          capture_output=True, timeout=LEDGER_TIMEOUT_SECONDS)


def ledger_command(action, path, *extra):
    return shlex.join(['uv', 'run', '--no-project', 'python', str(LEDGER_SCRIPT), action,
                       '--ledger', str(path), *extra])


def project_integration_branch(workspace):
    """The preauth config's `integration_branch`, or None when none is set or it cannot be read."""
    preauth = preauth_module()
    try:
        found = preauth.integration_branch(None, preauth.load_layers(workspace)[0])
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return found[0] if found else None


def round_ledger(workspace, sid, round_number, hcom_name):
    """The round's ledger in the main checkout's .lat, created unless an earlier activate of
    this round already made it."""
    lat = shared_lat_dir(workspace)
    path = lat / 'ledgers' / f'{sid}-r{round_number}.json'
    store = ledger_module().Store(path)
    if any(item.exists() for item in (store.path, store.seal, store.journal)):
        return path
    flags = ['--orchestrator', hcom_name, '--by', hcom_name]
    branch = project_integration_branch(workspace)
    if branch:
        flags += ['--integration-branch', branch]
    result = ledger_cli('init', '--ledger', path, '--workspace', lat.parent, *flags)
    if result.returncode:
        raise ValueError(f'工作總表建立失敗：{result.stderr.strip() or result.stdout.strip()}')
    return path


def ledger_check(path):
    """`(state, text)` of `lat-ledger check`: ok, fail, or unreadable (never a pass)."""
    try:
        result = ledger_cli('check', '--ledger', path)
    except (OSError, subprocess.SubprocessError) as exc:
        return 'unreadable', f'lat-ledger check 無法執行：{exc}'
    if result.returncode == 0:
        return 'ok', result.stdout.strip()
    if result.stdout.startswith('ledger check:'):
        return 'fail', result.stdout.strip()
    return 'unreadable', result.stderr.strip() or result.stdout.strip() or f'exit {result.returncode}'


def tracker_module():
    spec = importlib.util.spec_from_file_location('lat_tracker', SKILL_DIR / 'scripts/_lat_tracker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def tracker_warning(record):
    """The tracker warning text for the round's ledger tickets, or '' (never raises)."""
    try:
        module = tracker_module()
        return '\n'.join(module.tracker_warnings(ledger_module(), record['ledger_path'],
                                                 record['workspace']))
    except Exception as exc:  # noqa: BLE001 - a warning never blocks
        return f'tracker 檢查略過：{exc}'


def ledger_repair(path):
    """The repair that would make an unreadable ledger readable again, or None when none can.

    A well-formed ledger whose seal no longer matches keeps its content (`repair --reason`);
    a missing or malformed one is rebuilt from its journal while that is usable.
    """
    module = ledger_module()
    store = module.Store(path)
    try:
        module.parse_ledger(store.path.read_bytes())
        return ledger_command('repair', path, '--reason', '<原因>')
    except (OSError, ValueError, UnicodeError):
        pass
    try:
        module.read_journal(store)
    except module.Failure:
        return None
    return ledger_command('repair', path, '--from-journal', '--reason', '<原因>')


def ledger_gate(record, args):
    """Check the round's ledger before deactivating; returns the forced-close note or None."""
    path = record['ledger_path']
    state, text = ledger_check(path)
    if state == 'ok':
        return None
    force = ('補做（結案並附證據，或由主控取消並寫原因）後重跑；確定要結束時加 '
             '`--force-unfinished --reason "<原因>"` 強制停用。')
    if state == 'fail':
        if not args.force_unfinished:
            raise ValueError(f'工作總表核對未通過，拒絕停用：\n{text}\n{force}')
        module = ledger_module()
        by = record['hcom_name']
        try:
            with module.transaction(argparse.Namespace(ledger=path, by=by),
                                    'force-unfinished', reason=args.reason) as doc:
                doc['history'].append({'at': module.stamp(module.now()), 'by': by,
                                       'action': 'force-unfinished', 'reason': args.reason})
        except module.Failure as exc:
            raise ValueError(f'強制停用原因寫不進工作總表，未停用：{exc}') from exc
        return dict(reason=args.reason, saved_in='ledger', check=text)
    repair = ledger_repair(path)
    if repair:
        raise ValueError(f'工作總表無法讀取，拒絕停用：{text}\n先執行 `{repair}` 修復，'
                         '再重跑 deactivate（修復前強制停用也會拒絕）。')
    if not args.force_unfinished:
        raise ValueError(f'工作總表無法讀取，流水帳也重建不了，拒絕停用：{text}\n'
                         '確定要結束時加 `--force-unfinished --reason "<原因>"` 強制停用。')
    return dict(reason=args.reason, saved_in='session', check=text)


def ledger_context(record, text):
    """Append the round's `show` table to the recovery prompt, cut to the client's limit."""
    path = record.get('ledger_path')
    if not path:
        return text
    # The per-row table: recovery acts on row numbers, status and evidence.
    command = ledger_command('show', path, '--rows')
    try:
        result = ledger_cli('show', '--ledger', path, '--rows')
    except (OSError, subprocess.SubprocessError) as exc:
        result = SimpleNamespace(returncode=1, stdout='', stderr=str(exc))
    limit = CONTEXT_LIMITS[record['client']]
    if result.returncode:
        detail = result.stderr.strip() or f'exit {result.returncode}'
        tail = (f'\nLedger: {path}. Stop dependent work and report; repair it as the error '
                'says, never recreate it by hand.')
        room = max(0, limit - len(text) - len(tail) - len('\n\nLAT work ledger error: '))
        if len(detail) > room:
            # The repair hint ends lat-ledger's messages; keep the end.
            detail = '…' + detail[len(detail) - max(0, room - 1):]
        return f'{text}\n\nLAT work ledger error: {detail}{tail}'
    full = f'{text}{LEDGER_HEADING}its `show` output follows and counts as running `{command}`\n\n'
    table = result.stdout.rstrip('\n')
    if len(full) + len(table) <= limit:
        return full + table
    cut = f'{text}{LEDGER_HEADING}`show` output cut to fit the hook limit; run `{command}` for the rest\n\n'
    lines = table.splitlines()
    kept = []
    for line in lines:
        note = f'\n… {len(lines) - len(kept)} more lines not shown'
        if len(cut) + len('\n'.join(kept + [line])) + len(note) > limit:
            break
        kept.append(line)
    return cut + '\n'.join(kept) + f'\n… {len(lines) - len(kept)} more lines not shown'


def start_autoclean(workspace):
    """Hand off to automatic cleanup, which logs and returns at once; it never fails the caller."""
    try:
        spec = importlib.util.spec_from_file_location('lat_autoclean', AUTOCLEAN_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.trigger(workspace)
    except Exception as error:  # noqa: BLE001 - cleanup must never block a round starting or ending
        print(f'自動清理未啟動：{error}')


def reap_command(*args):
    """The service reaper beside this script; LAT_REAP_COMMAND replaces it in tests."""
    replacement = shlex.split(os.environ.get('LAT_REAP_COMMAND', ''))
    return [*(replacement or [sys.executable, str(Path(__file__).with_name('lat-reap.py'))]),
            *args]


def reap_on_deactivate(record):
    """End this controller's keeps, then close leftovers; a failure prints one line only."""
    steps = [('reap', '--trigger', 'deactivate')]
    if record.get('hcom_name'):
        steps.insert(0, ('release', '--by', record['hcom_name']))
    for step in steps:
        try:
            # The reaper waits up to 30 seconds for its lock, then 10 for SIGTERM to work.
            result = subprocess.run(reap_command(*step), text=True, capture_output=True,
                                    timeout=REAP_TIMEOUT_SECONDS)
        except (OSError, subprocess.TimeoutExpired) as error:
            print(f'服務回收未完成：{error}')
            return
        if result.returncode:
            lines = (result.stderr.strip() or result.stdout.strip()).splitlines()
            print(f'服務回收未完成：{lines[-1] if lines else f"exit {result.returncode}"}')
            return
        print(result.stdout, end='')


def pointer(path, record):
    # Claude compaction drops references; inline the two that dispatch and closing rely on.
    # Codex caps hook context near 2,500 tokens, so it keeps re-reading them itself.
    inline = record['client'] == 'claude'
    refs = ('skill_dir/references/agents.md, skill_dir/references/task-cards.md, '
            if not inline else '')
    text = (f'LAT recovery record: {path}\n'
            'Before any dependent action, read this record, then fully re-read '
            f'skill_dir/SKILL.md, {refs}progress_path, and all decision records '
            'in decisions_path. Resolve these paths from the record. Reconcile the progress '
            'index with the tracker; preserve the existing checklist. Verify prior human '
            'authorization and pending decisions before continuing. Missing or corrupt data: '
            'stop dependent work and report; never infer authorization or reset progress.')
    if inline:
        text += ('\nThe full current text of references/agents.md and '
                 'references/task-cards.md follows; it counts as re-reading them.')
        for name in INLINE_REFERENCES:
            reference = Path(record['skill_dir']) / name
            body = reference.read_text(encoding='utf-8')
            text += f'\n\n===== {reference} =====\n{body}'
    return text


def release_own_wait(workspace, name):
    """End the controller's own wait so a later activation does not report it as expired."""
    path = shared_lat_dir(workspace) / 'watch/waits' / f'{name}.json'
    if not path.parent.is_dir():
        return
    # Same lock file lat-watch uses for this declaration.
    with (path.parent / f'.{path.stem}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        original = current_bytes(path)
        if original is None:
            return
        declaration = json.loads(original)
        if not isinstance(declaration, dict) or not (
                declaration.get('active', True) or declaration.get('expiry_nudge_pending')
                or declaration.get('expiry_notice')):
            return
        # Also drop an expiry nudge or notice still queued for delivery, as a normal release does.
        declaration.pop('expiry_notice', None)
        declaration.update(active=False, released_reason='deactivated',
                           released_at_utc=datetime.now(timezone.utc).isoformat(),
                           expiry_count=0, expiry_declared_at=[], expiry_notified=False,
                           expiry_nudge_pending=False)
        write_json_atomic(path, declaration, expected=original)


def remove_empty_questions(panel, workspace, record):
    """Delete this controller's `.lat/questions/` file once cleanup leaves no question in it.

    The root `.lat` file of older bindings is never touched. Never raises: ending the round
    matters more than tidying the file.
    """
    try:
        path = panel.new_questions_path(workspace, record['hcom_name'])
        if panel_module('questions').remove_empty_questions(path, record['decisions_path']):
            print(f'已刪除空問題檔：{path}')
    except (OSError, ValueError, KeyError) as error:
        print(f'問題檔未收尾：{error}')


def deactivate(args):
    if args.successor and not HCOM_NAME.fullmatch(args.successor):
        raise ValueError('Invalid successor HCOM name; record unchanged')
    if args.successor:
        try:
            agents = watch_module().list_hcom()
        except (OSError, ValueError) as error:
            raise ValueError(f'--successor: HCOM agent list unreadable ({error}); record '
                             'unchanged. Retry, or deactivate without --successor') from None
        args.successor = full_hcom_name(agents, args.successor, '--successor')
    args.reason = (args.reason or '').strip()
    if args.force_unfinished and not args.reason:
        raise ValueError('--force-unfinished needs a non-empty --reason; record unchanged')
    if args.skip_retro and not args.reason:
        raise ValueError('--skip-retro needs a non-empty --reason; record unchanged')
    if args.reason and not (args.force_unfinished or args.skip_retro):
        raise ValueError('--reason only goes with --force-unfinished or --skip-retro; '
                         'record unchanged')
    workspace = args.workspace.resolve(strict=True)
    sid = session_id(args.session_id or os.environ.get(SESSION_ENV[args.client]))
    path = session_path(workspace, sid)
    lock_record = dict(workspace=str(workspace), session_id=sid)
    _, lock_path, _ = watcher_paths(lock_record)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        original = current_bytes(path)
        record = read_json(path)
        expected = dict(client=args.client, session_id=sid, role='orchestrator',
                        workspace=str(workspace))
        if any(record.get(key) != value for key, value in expected.items()):
            raise ValueError('Controller identity does not match; record unchanged')
        forced = None
        retro_note = None
        was_active = record['status'] == 'active'
        review = None
        if record['status'] == 'active' and record.get('ledger_path'):
            try:
                forced = ledger_gate(record, args)
            except ValueError as refusal:
                tracker = tracker_warning(record)
                raise ValueError(f'{refusal}\n\n{tracker}' if tracker else str(refusal)) from refusal
            retro_note = retro_gate(record, args)
        if was_active:
            # A round's grant never outlives it; failing to end it leaves the record active.
            reason = ('handover' if args.successor else
                      'cancelled' if args.force_unfinished else 'delivered')
            unattended = unattended_module()
            try:
                unattended.end_round_grant(path.parent.parent, sid, reason)
            except (OSError, ValueError, unattended.Refused) as error:
                raise ValueError(f'無人授權無法結束（{error}）；record unchanged') from None
            try:
                review = unattended.refresh_review_locked(path.parent.parent, sid)
            except (OSError, ValueError, unattended.Refused) as error:
                review = dict(path=None, error=error)
        _stop_watcher_locked(record)
        if record.get('hcom_name'):
            release_own_wait(workspace, record['hcom_name'])
        panel = panel_module()
        try:
            panel.clear_status_display(panel.resolve_session_binding(sid))
        except (OSError, ValueError, KeyError):
            pass
        removed = panel.unbind_controller(sid)
        if record.get('hcom_name'):
            remove_empty_questions(panel, workspace, record)
        if record['status'] == 'active' and not legacy_record(record):
            record['final_report_pending'] = True
        if record['status'] not in ENDED:
            record['ended_at_utc'] = datetime.now(timezone.utc).isoformat()
        record['status'] = 'ended'
        if args.successor:
            record['successor'] = args.successor
        if forced:
            # A readable ledger keeps the reason in its history; the copy here feeds the final report.
            record.update(force_unfinished_reason=forced['reason'],
                          force_unfinished_saved_in=forced['saved_in'],
                          force_unfinished_check=forced['check'])
        write_json_atomic(path, record, expected=original)
    print(path)
    print(json.dumps({'removed': removed}))
    if forced:
        print(f'已強制停用，未結案原因寫入{"工作總表歷史" if forced["saved_in"] == "ledger" else "session 紀錄"}：'
              f'{forced["reason"]}')
    if retro_note:
        print(retro_note)
    if record.get('ledger_path') and was_active:
        tracker = tracker_warning(record)
        if tracker:
            print(tracker)
    if was_active and review and review.get('error'):
        print(f'回顧檔未更新：{review["error"]}')
    elif was_active and review and review['path']:
        print(f'本輪回顧檔：{review["path"]}' + ('（換班：寫進交接，接手主控讀它）'
                                                 if args.successor else ''))
    reap_on_deactivate(record)
    start_autoclean(workspace)


def duty_path(sid):
    return reports_directory() / f'{sid}.duty.json'


def duty_command(record):
    return shlex.join([
        'uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()), 'duty',
        '--client', record['client'], '--workspace', record['workspace'],
        '--text', f'<{DUTY_LIMIT} 字以內：這個主控負責做什麼>',
        '--expected', '<做完後使用者會看到什麼>',
    ])


DUTY_LINK = re.compile(r'\[([^\[\]]+)\]\(([^\s()]+)\)')
_DUTY_HOST = re.compile(r'[^\s\x00-\x1f\x7f#%/?<>\\^|\[\]@:]+')


def _ipv4_number(part):
    if re.fullmatch(r'0[xX][0-9a-fA-F]*', part):
        return int(part[2:] or '0', 16)
    if re.fullmatch(r'0[0-7]+', part):
        return int(part, 8)
    if re.fullmatch(r'0[0-9]+', part):
        return -1  # numeric but not valid octal: never an address
    if re.fullmatch(r'[0-9]+', part):
        return int(part)
    return None


def _valid_ipv4_like(host):
    """A host whose last label is numeric must be a valid IPv4 address, as the board's parser demands."""
    labels = host.rstrip('.').split('.') if host.rstrip('.') else ['']
    if _ipv4_number(labels[-1]) is None and not re.fullmatch(r'0[xX]', labels[-1]):
        return True
    if len(labels) > 4:
        return False
    numbers = [_ipv4_number(label) if label else None for label in labels]
    if any(n is None for n in numbers):
        return False
    return all(0 <= n < 256 for n in numbers[:-1]) and 0 <= numbers[-1] < 256 ** (5 - len(numbers))


def _web_link(url):
    """Whether the board makes ``url`` a link: an http/https address its URL parser accepts."""
    match = re.match(r'(?i)(https?):[/\\]*(.+)', url)
    if not match:
        return False
    try:
        parts = urlsplit(f'{match.group(1)}://{match.group(2)}')
        parts.port
    except ValueError:
        return False
    host = parts.hostname
    if host and ':' in host:
        try:
            ipaddress.IPv6Address(host.split('%')[0])
        except ValueError:
            return False
        return '%' not in host
    if not (host and _DUTY_HOST.fullmatch(host) and _valid_ipv4_like(host)):
        return False
    try:
        for label in host.split('.'):
            if label and (not label.isascii() or label.lower().startswith('xn--')):
                label.encode('idna').decode('idna')
    except (UnicodeError, ValueError):
        return False
    return True


def shown_duty(text):
    """``text`` as the board shows it: a web link ``[a](url)`` is just ``a``."""
    return DUTY_LINK.sub(lambda m: m.group(1) if _web_link(m.group(2)) else m.group(0), text)


def checked_duty(text, expected, flags=('--text', '--expected')):
    """The stripped duty fields, or ValueError naming ``flags`` when they are unusable.

    The limit counts what the board shows: ``[text](http/https url)`` counts as ``text``."""
    text, expected = text.strip(), expected.strip()
    if not text or not expected:
        raise ValueError(f'{flags[0]} and {flags[1]} must not be empty; duty unchanged')
    shown = len(shown_duty(text))
    if '\n' in text or shown > DUTY_LIMIT:
        raise ValueError(f'{flags[0]} must be one line of at most {DUTY_LIMIT} characters '
                         f'(got {shown}); duty unchanged')
    return text, expected


def write_duty(sid, text, expected):
    path = duty_path(sid)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # The report lock: the board's pruning deletes this file with the report file under it.
    with (path.parent / f'{sid}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        write_json_atomic(path, dict(
            text=text, expected=expected,
            time=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')))
    return path


def record_duty(args):
    """Write or replace this controller's duty, which the board shows on its card."""
    text, expected = checked_duty(args.text, args.expected)
    workspace = args.workspace.resolve(strict=True)
    sid = session_id(os.environ.get(SESSION_ENV[args.client]))
    try:
        record = read_json(workspace / '.lat/sessions' / f'{sid}.json')
    except FileNotFoundError:
        record = {}
    expected_identity = dict(client=args.client, session_id=sid, role='orchestrator',
                             workspace=str(workspace), status='active')
    if any(record.get(key) != value for key, value in expected_identity.items()):
        raise ValueError('No active controller record for this session; duty unchanged')
    print(write_duty(sid, text, expected))


def duty_reminder(decisions, question_id):
    """One line on the current duty for a confirmation question, or None unless the caller is
    an active controller. Never raises."""
    try:
        text = (Path(decisions) / f'{question_id}.md').read_text(encoding='utf-8')
        advisor = next((line.split(':', 1)[1].lower().split() for line in text.splitlines()
                        if re.match(r'^- advisor:', line, re.IGNORECASE)), [])
        if advisor[:2] not in (['exempt', 'ticket-confirmation'], ['exempt', 'spec-confirmation']):
            return None
        workspace = Path(decisions).resolve().parent.parent
        for client, variable in SESSION_ENV.items():
            value = os.environ.get(variable)
            if not value:
                continue
            try:
                record = read_json(Path(decisions).parent / 'sessions'
                                   / f'{session_id(value)}.json')
            except (OSError, ValueError):
                continue
            if (Path(str(record.get('workspace'))).resolve() == workspace and all(
                    record.get(key) == expected for key, expected in dict(
                        client=client, session_id=value, role='orchestrator',
                        status='active').items())):
                break
        else:
            return None
        try:
            duty = read_json(duty_path(record['session_id'])).get('text')
        except (OSError, ValueError):
            duty = None
        duty = ' '.join(duty.split()) if isinstance(duty, str) else None
        current = f'目前職責：{duty}' if duty else '目前沒有職責紀錄'
        return (f'{current}。任務改變就覆蓋職責，寫一句涵蓋本輪所有任務：'
                f'{duty_command(record)}')
    except Exception:
        return None


def missing_duty(record, message):
    """Why this question or DONE Stop should be held for a duty not on record, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    if legacy_record(record) or not lines or not lines[-1].startswith(DUTY_TAGS):
        return None
    path = duty_path(record['session_id'])
    # A reports location that is not a directory cannot hold a duty either; the report write warns.
    if path.is_file() or (path.parent.exists() and not path.parent.is_dir()):
        return None
    return ('LAT 職責檢查未通過：看板上還沒有這個主控的職責。先執行 '
            f'`{duty_command(record)}`，再照原樣結束回合。任務改變時用同一指令覆蓋。')


def context(text, event='SessionStart'):
    print(json.dumps({'hookSpecificOutput': {'hookEventName': event,
                                            'additionalContext': text}}))


def configure(args):
    if args.client == 'codex':
        path = args.codex_home.expanduser().resolve() / 'hooks.json'
    else:
        path = args.claude_settings.expanduser().resolve()
    original = current_bytes(path)
    config = json.loads(original) if original is not None else {}
    if not isinstance(config, dict) or not isinstance(config.get('hooks', {}), dict):
        raise ValueError('Expected hooks.json object with a hooks object')
    if args.action == 'uninstall' and 'hooks' not in config:
        print('No changes')
        return
    updated = copy.deepcopy(config)
    events = updated.setdefault('hooks', {})
    for event in HOOK_EVENTS:
        if args.action == 'uninstall' and event not in events:
            continue
        groups = events.setdefault(event, [])
        if not isinstance(groups, list) or any(not isinstance(g, dict) for g in groups):
            raise ValueError(f'Expected {event} matcher groups')
        if args.client == 'codex':
            owned = [g for g in groups if g.get('name') == GROUP_NAME]
        else:
            # Claude settings groups have no name field; own the group holding our command.
            owned = [g for g in groups if isinstance(g.get('hooks'), list)
                     and any(is_lat_command(h) for h in g['hooks'])]
        if args.action == 'install':
            command = ['uv', 'run', '--no-project', 'python',
                       str(SKILL_DIR / 'scripts/lat-session.py'), 'hook']
            if args.client == 'claude':
                command += ['--client', 'claude']
            command = shlex.join(command)
            handler = dict(type='command', command=command)
            if owned:
                # Own only our command, preserving unknown fields and added third-party handlers.
                if len(owned) != 1:
                    raise ValueError('Duplicate LAT groups; inspect hooks.json')
                group = owned[0]
                handlers = group.get('hooks')
                if not isinstance(handlers, list):
                    raise ValueError('Invalid LAT command group')
                lat_handlers = [h for h in handlers if is_lat_command(h)]
                # An unnamed Claude group may be shared; resetting its matcher would
                # change when the other handlers run.
                if args.client == 'claude' and len(lat_handlers) != len(handlers):
                    raise ValueError(f'LAT hook shares a {event} group with other handlers; '
                                     'move them to their own group and retry')
                if len(lat_handlers) > 1:
                    raise ValueError('LAT group ownership is ambiguous; inspect hooks.json')
                if lat_handlers:
                    lat_handlers[0].update(handler)
                else:
                    handlers.append(handler)
                if event in MATCHERS:
                    group['matcher'] = MATCHERS[event]
                else:
                    group.pop('matcher', None)
            else:
                group = dict(hooks=[handler])
                if args.client == 'codex':
                    group['name'] = GROUP_NAME
                if event in MATCHERS:
                    group['matcher'] = MATCHERS[event]
                groups.append(group)
        else:
            for group in owned:
                handlers = group.get('hooks')
                if not isinstance(handlers, list):
                    raise ValueError('Invalid LAT command group')
                group['hooks'] = [h for h in handlers if not is_lat_command(h)]
                if not group['hooks'] and set(group) <= {'name', 'matcher', 'hooks'}:
                    groups.remove(group)
            # Install may have added the event; leave no empty list behind for it.
            if owned and not groups:
                del events[event]
    if updated == config:
        print('No changes')
        return
    before = original.decode() if original is not None else ''
    after = json.dumps(updated, indent=2, ensure_ascii=False) + '\n'
    if args.preview:
        print(''.join(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                                         fromfile=str(path), tofile=str(path))), end='')
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if current_bytes(path) != original:
        raise ValueError('Concurrent hooks.json change; retry after inspection')
    if original is not None:
        with tempfile.NamedTemporaryFile(prefix=f'{path.name}.lat-backup-', dir=path.parent,
                                         delete=False) as backup:
            backup.write(original)
            print(f'Backup: {backup.name}')
    write_json_atomic(path, updated, expected=original)
    if args.client == 'codex':
        print(f'Updated {path}; review changed hooks through Codex /hooks before use')
    else:
        print(f'Updated {path}; restart Claude Code sessions and confirm the hook in /hooks')


def is_lat_command(handler):
    if not isinstance(handler, dict) or handler.get('type') != 'command':
        return False
    try:
        command = shlex.split(handler.get('command', ''))
        return (len(command) in (6, 8) and command[:4] == ['uv', 'run', '--no-project', 'python']
                and Path(command[4]).name in COMMAND_NAMES and command[5] == 'hook'
                and command[6:] in ([], ['--client', 'claude']))
    except (ValueError, TypeError):
        return False


def question_tag(message):
    """The question tag (DECIDE, or the retired HELP) that starts the last nonblank line, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    return next((tag[:-1] for tag in QUESTION_TAGS if lines and lines[-1].startswith(tag)), None)


def tag_line_questions(message):
    """`(ID, N)` for each `<ID> r<N>` after the last line's question tag, in order, once each."""
    last = [line for line in message.splitlines() if line.strip()][-1]
    return list(dict.fromkeys(re.findall(
        r'(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)[ \t]+r([0-9]+)(?![A-Za-z0-9_])',
        last.split(':', 1)[1])))


def tag_line_identifiers(message):
    """`<ID> r<N>` written after the last line's question tag."""
    return set(tag_line_questions(message))


def question_identifiers(message):
    """`❓ **<ID> r<N>**` headings plus `<ID> r<N>` on the last line's tag."""
    return set(QUESTION_HEADING.findall(message)) | tag_line_identifiers(message)


def listed_questions(message):
    """The questions a message asks, in order: the tag line's, else the `❓` headings'."""
    return tag_line_questions(message) or list(dict.fromkeys(QUESTION_HEADING.findall(message)))


def own_questions_path(panel, record):
    """This controller's bound question file, or None when its session has no panel binding."""
    binding = next((item for item in panel.list_bindings()
                    if item.get('session_id') == record['session_id']), None)
    if binding is None:
        return None
    if binding.get('client') != record['client'] or binding.get('workspace') != record['workspace']:
        raise ValueError('面板綁定與主控紀錄不符')
    return Path(binding['questions_path'])


def read_questions(path):
    return panel_module('questions').parse_questions(
        path.read_text(encoding='utf-8')) if path.exists() else []


def waiting_question(questions, identifier, revision):
    return next((question for question in questions
                 if question['id'] == identifier and question['status_label'] == '待答'
                 and question['revision'] == int(revision)), None)


def question_delivery(record, message):
    """`(text, warning)`: the listed questions as plain text from the bound question file.

    Unbound sessions get nothing. Delivery never changes the check result, so any
    failure only becomes a one-line warning.
    """
    try:
        panel = panel_module()
        path = own_questions_path(panel, record)
        if path is None:
            return '', ''
        questions = read_questions(path)
        shown, missing = [], []
        for identifier, revision in listed_questions(message):
            question = waiting_question(questions, identifier, revision)
            if question is None:
                missing.append(f'{identifier} r{revision}')
            else:
                shown.append(panel_module('questions').question_plain_text(question))
    except Exception as exc:  # noqa: BLE001 - never let delivery break the Stop hook
        return '', f'LAT 題目代送失敗，請到面板查看題目：{exc}'
    warning = ('LAT 題目代送失敗：自己的問題檔沒有 ' + '、'.join(missing)
               + ' 的待答題目，請到面板查看。') if missing else ''
    return QUESTION_SEPARATOR.join(shown), warning


def announced_questions(record):
    """Question IDs and revisions this session already asked in a reported DECIDE or old HELP.

    An unreadable report log counts as nothing asked; the report write warns about it.
    """
    announced = set()
    try:
        lines = reports_path(record).read_bytes().splitlines()
    except OSError:
        return announced
    for line in lines:
        try:
            item = json.loads(line)
        except (ValueError, UnicodeDecodeError):
            continue
        if (isinstance(item, dict) and item.get('tag') in ('DECIDE', 'HELP')
                and isinstance(item.get('message'), str) and question_tag(item['message'])):
            announced |= question_identifiers(item['message'])
    return announced


# A style question under an allowed appearance check goes to the advisors, not the user.
LOOK_NEXT_STEP = ('不要提問：交兩位參謀定案，結論引用 check 那行，下一次回報附結果網址讓使用者可以反對。')


def preauth_module():
    spec = importlib.util.spec_from_file_location('lat_preauth', PREAUTH_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def unquoted_newlines_end_commands(command):
    """The text with each newline outside quotes turned into `;`, so a line ends a command."""
    out, quote, escaped = [], None, False
    for c in command:
        if escaped:
            escaped = False
        elif c == '\\' and quote != "'":
            escaped = True
        elif quote and c == quote:
            quote = None
        elif not quote and c in '\'"':
            quote = c
        elif not quote and c == '\n':
            c = ';'
        out.append(c)
    return ''.join(out)


def gh_issue_commands(command):
    """`(positionals, repo, comment, body, operators, plain, start, end)` for each `gh` command.

    `body` is `('text', <text>)` for `--body`, `('file', <path>)` for `--body-file`, else
    None; `operators` are the shell operators after the command, in order; `plain` is False
    when something before it (a variable or `env` prefix, `cd`) can change what it does.
    Raises ValueError when the text cannot be split."""
    lexer = shlex.shlex(unquoted_newlines_end_commands(command), posix=True,
                        punctuation_chars=True)
    lexer.whitespace_split = True
    words, found = list(lexer), []
    for index, word in enumerate(words):
        if Path(word).name != 'gh':
            continue
        positionals, repo, comment, body = [], None, '', None
        plain = ((index == 0 or set(words[index - 1]) <= SHELL_OPERATORS) and
                 not {'cd', 'pushd', 'popd'} & set(words[:index]))
        rest = words[index + 1:]
        while rest and not set(rest[0]) <= SHELL_OPERATORS:
            word, rest = rest[0], rest[1:]
            name, joined, value = word.partition('=')
            if name in ('-c', '--comment', '-R', '--repo', '-r', '--reason',
                        '-b', '--body', '-F', '--body-file'):
                if not joined:
                    value, rest = (rest[0], rest[1:]) if rest else ('', rest)
            elif word[:2] in ('-c', '-R', '-r', '-b', '-F') and len(word) > 2:
                name, value = word[:2], word[2:]
            elif not word.startswith('-'):
                positionals.append(word)
            if name in ('-c', '--comment'):
                comment = value
            elif name in ('-R', '--repo'):
                repo = value
            elif name in ('-b', '--body'):
                body = ('text', value)
            elif name in ('-F', '--body-file'):
                body = ('file', value, index == 0)
        found.append((positionals, repo, comment, body, [word for word in words[index + 1:] if set(word) <= SHELL_OPERATORS], plain,
                      index, len(words) - len(rest)))
    return found


def new_body(edit, command, cwd):
    """The text a `gh issue edit` leaves in the issue, or None when the check cannot be sure
    of it: shell expansion in the text, a file that is not a plain file, or a command that
    writes files."""
    kind, value, *lead = edit
    if kind == 'text':
        return None if re.search(r'[$`]', value) else value
    # Only a file nothing else in the command can have rewritten first: the edit leads.
    if value == '-' or re.search(r'>|\btee\b', command) or not lead[0]:
        return None
    path = Path(cwd) / value
    try:
        return path.read_text() if path.is_file() else None
    except (OSError, UnicodeDecodeError):
        return None


def issue_closes(command):
    """`(issue, repo, comment, edits)` for each `gh issue close` in the shell text; `edits`
    are the `gh issue edit` commands of the same issue that come earlier in the command."""
    found, closes = gh_issue_commands(command), []
    for position, (positionals, repo, comment, *_) in enumerate(found):
        if positionals[:2] == ['issue', 'close'] and positionals[2:]:
            after = len(found[position][4])
            # Trust an edit only when it runs right before the close, joined by `&&`, and
            # neither command is changed by a prefix: nothing in between can alter the body.
            edits = [edit[:4] + (edit[4][:len(edit[4]) - after],
                                 edit[5] and found[position][5] and
                                 edit[7] + 1 == found[position][6])
                     for edit in found[:position]
                     if edit[0][:2] == ['issue', 'edit'] and edit[0][2:3] == positionals[2:3]]
            closes.append((positionals[2], repo, comment, edits))
    return closes


def issue_body(issue, repo, cwd):
    """The issue body from gh, or `(None, reason)` when it cannot be read."""
    command = ['gh', 'issue', 'view', issue, '--json', 'body', '-q', '.body']
    if repo:
        command += ['-R', repo]
    try:
        result = subprocess.run(command, cwd=cwd, text=True, capture_output=True,
                                timeout=GH_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError) as error:
        return None, str(error)
    if result.returncode != 0:
        return None, result.stderr.strip() or f'gh exited {result.returncode}'
    return result.stdout, None


EDIT_BODY = 'edit body'


def edit_body(edits, repo, command, cwd):
    """`(body, EDIT_BODY)` when the last earlier `gh issue edit` sets a body the check can
    read and surely runs before the close; else `(None, None)` and the issue is read from
    GitHub as before."""
    setting = [edit for edit in edits if edit[3]]
    if not setting or setting[-1][1] != repo or not setting[-1][5]:
        return None, None
    if set(setting[-1][4]) != {'&&'}:  # the close must run only if the edit succeeded
        return None, None
    body = new_body(setting[-1][3], command, cwd)
    return (body, EDIT_BODY) if body is not None else (None, None)


def close_problem(record, issue, body, comment, edited=False, new=False):
    """Why closing is refused, or None. Unchecked items pass only when the comment cites a
    decision record holding a human answer for that revision."""
    body = re.sub(r'^[ \t]*```.*?^[ \t]*```', '', body, flags=re.MULTILINE | re.DOTALL)
    unchecked = [item.strip() or '(blank)' for item in UNCHECKED_ITEM.findall(body)]
    if not unchecked:
        return None
    decisions = Path(record['decisions_path'])
    cited = [f'{name} r{revision}' for name, revision in CITED_DECISION.findall(comment)
             if (decisions / f'{name}.md').is_file()]
    problems = []
    for basis in cited:
        problem = preauth_module().prior_promise_problem(basis, decisions)
        if problem is None:
            return None
        problems.append(problem)
    items = '\n'.join(f'  - [ ] {item}' for item in unchecked)
    why = ('；'.join(problems) if problems else
           'the close comment (-c/--comment) cites no decision record as `<ID> r<N>`')
    note = ('\nThe items above come from the new body this command sets with `gh issue edit`; '
            'check them off in that body first.' if new else
            '\nThis command also edits the issue, but the check runs before the command, so '
            'that edit has not taken effect yet. Run the check-off edit as its own command, '
            'confirm it, then close in a separate command.' if edited else '')
    return (f'Blocked: issue {issue} still has unchecked acceptance items:\n{items}\n'
            f'Check them off once they have evidence, or close with a comment that cites the '
            f'decision record where the user agreed to drop them ({why}).{note}')


def close_check(record, payload):
    """PreToolUse: refuse `gh issue close` while the issue has unchecked acceptance items."""
    command = payload.get('tool_input', {}).get('command', '')
    if isinstance(command, list):
        # A list runs as is; a shell given `-c <script>` runs its last word.
        command = (str(command[-1]) if command and Path(str(command[0])).name in
                   ('sh', 'bash', 'zsh', 'dash') else shlex.join(map(str, command)))
    if not isinstance(command, str):
        return 0
    try:
        closes = issue_closes(command)
    except ValueError as error:
        if not re.search(r'\bgh\b.*\bissue\b.*\bclose\b', command, re.DOTALL):
            return 0
        print(f'Blocked: this command mentions `gh issue close` but the close check cannot '
              f'read it ({error}). Run `gh issue close` as its own command; for other text '
              'that only mentions it, pass the text from a file or with -m.', file=sys.stderr)
        return 2
    for issue, repo, comment, edits in closes:
        body, error = edit_body(edits, repo, command, payload['cwd'])
        if body is None:
            body, error = issue_body(issue, repo, payload['cwd'])
        if body is None:
            close_warning(f'讀不到票 {issue} 的內容（{error}）')
            continue
        problem = close_problem(record, issue, body, comment, bool(edits),
                                new=error == EDIT_BODY)
        if problem:
            print(problem, file=sys.stderr)
            return 2
    return 0


def close_warning(detail):
    print(json.dumps({'systemMessage': f'LAT 關票檢查未執行，未攔下：{detail}'},
                     ensure_ascii=False))


def question_sent(session_id, questions_paths, identifier):
    """Whether a question already reached the user, in any revision.

    It did when it is in one of the controller's own question files or their archives,
    or when a DECIDE or old HELP this session reported named it.
    """
    archive = panel_module('questions')._archive_path
    for questions_path in questions_paths:
        for path in (Path(questions_path), archive(questions_path)):
            if any(question['id'] == identifier for question in read_questions(path)):
                return True
    return any(name == identifier
               for name, _ in announced_questions(dict(session_id=session_id)))


def sent_question_paths(record):
    """The controller's question files, where a sent question stays after unbinding."""
    panel = panel_module()
    paths = {own_questions_path(panel, record)} - {None}
    if record.get('hcom_name'):
        paths |= {panel.new_questions_path(record['workspace'], record['hcom_name']),
                  panel.legacy_questions_path(record['workspace'], record['hcom_name'])}
    return paths


def question_preauth(decision_path, *, workspace, session_id, questions_paths):
    """`(verdict, check line, sent, action)` rechecked under the current settings, or None when
    the record has no `- action:` line. An earlier `- preauth:` line is never read."""
    found = read_decision_action(decision_path)
    if found is None:
        return None
    action, branch, commit = found
    module = preauth_module()
    result = module.evaluate(action, branch=branch, commit=commit, workspace=workspace,
                             session=session_id)
    sent = question_sent(session_id, questions_paths, Path(decision_path).stem)
    return result['verdict'], module.verdict_line(result), sent, action


def preauth_stop_check(record, message):
    """`(reason, notes)`: hold questions not yet sent that the current settings allow;
    a sent one passes with a reminder, since only the user can release it."""
    decisions = Path(record['decisions_path'])
    questions_paths = sent_question_paths(record)
    held, looks, notes = [], [], []
    for identifier in sorted({name for name, _ in question_identifiers(message)}):
        path = decisions / f'{identifier}.md'
        if not path.is_file():
            continue
        found = question_preauth(path, workspace=record['workspace'],
                                 session_id=record['session_id'],
                                 questions_paths=questions_paths)
        if found is None or found[0] != 'allow':
            continue
        if found[2]:
            notes.append(f'LAT 預先授權提醒：{identifier} 此題目前已預先授權，可由使用者決定撤回'
                         f'（{found[1]}）。')
        elif found[3] == 'appearance':
            looks.append(f'{identifier}（{found[1]}）')
        else:
            held.append(f'{identifier}（{found[1]}）')
    reasons = []
    if held:
        reasons.append('LAT 預先授權檢查未通過：' + '；'.join(held)
                       + ' 尚未送出，依當下設定可以不問直接做。不要提問：直接以 '
                       '`lat-preauth.py do` 執行（它會記一筆），並在待決紀錄寫明改依預先授權處理。')
    if looks:
        reasons.append('LAT 預先授權檢查未通過：' + '；'.join(looks) + ' 尚未送出，外觀修改已預先授權。'
                       + LOOK_NEXT_STEP)
    return ('\n'.join(reasons) or None), notes


def preauth_ask_stop_check(record, message):
    """`(reason, notes)` for questions whose advisor line is `exempt preauth-ask`: each must
    have a `- action:` line and, rechecked now, an ask whose every reason is one only the user
    can lift (USER_ONLY_KINDS). A reason the check could not judge, or a recheck that
    fails, only warns for that question."""
    decisions = Path(record['decisions_path'])
    module = preauth_module()
    held, notes = [], []
    for identifier, revision in sorted(question_identifiers(message)):
        path = decisions / f'{identifier}.md'
        if not path.is_file() or read_advisor_words(path)[:2] != ['exempt', 'preauth-ask']:
            continue
        name = f'{identifier} r{revision}'
        found = read_decision_action(path)
        if found is None:
            held.append(f'{name}：沒有 `- action:` 行')
            continue
        action, branch, commit = found
        try:
            result = module.evaluate(action, branch=branch, commit=commit,
                                     workspace=record['workspace'], session=record['session_id'])
        except Exception as exc:  # noqa: BLE001 - a broken recheck never holds the Stop
            notes.append(f'LAT 免諮詢 preauth-ask 重查發生錯誤，未攔下：{name}（{exc}）。')
            continue
        if result['verdict'] == 'allow':
            held.append(f'{name}：重查結果為 allow（{module.verdict_line(result)}）')
            continue
        pairs = list(zip(result['reason_kinds'], result['reasons']))
        others = [f'{kind}：{reason}' for kind, reason in pairs
                  if kind not in module.USER_ONLY_KINDS and kind != 'error']
        unjudged = [reason for kind, reason in pairs if kind == 'error']
        if others:
            held.append(f'{name}：原因含參謀可能定案的類別（' + '；'.join(others) + '）')
        elif unjudged:
            notes.append(f'LAT 免諮詢 preauth-ask 重查無法判斷，未攔下：{name}（'
                         + '；'.join(unjudged) + '）。')
    reason = ('LAT 免諮詢 preauth-ask 核對未通過：' + '；'.join(held)
              + '。這些題目不符合免諮詢條件：改依參謀流程諮詢，或在紀錄改寫正確的參謀行後重新提問。'
              ) if held else None
    return reason, notes


def exempt_basis_stop_check(record, message):
    """`(reason, notes)` for questions whose exemption needs a `- exempt-basis:` line. Settings
    that cannot be read, or a check that fails, only warn for that question."""
    decisions = Path(record['decisions_path'])
    module = preauth_module()
    held, notes = [], []
    for identifier, revision in sorted(question_identifiers(message)):
        path = decisions / f'{identifier}.md'
        category = exempt_basis_category(read_advisor_words(path)) if path.is_file() else None
        if category is None:
            continue
        name = f'{identifier} r{revision}'
        try:
            error, warning = module.exempt_basis_problem(category, read_exempt_basis(path), decisions)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 免諮詢依據核對發生錯誤，未攔下：{name}（{exc}）。')
            continue
        if error:
            held.append(f'{name}：{error}')
        elif warning:
            notes.append(f'LAT 免諮詢依據無法判斷，未攔下：{name}（{warning}）。')
    reason = ('LAT 免諮詢依據核對未通過：' + '；'.join(held)
              + '。這些題目不符合免諮詢條件：改依參謀流程諮詢，或在紀錄改寫正確的依據後重新提問。'
              ) if held else None
    return reason, notes


def owes_tried(path, record, already_asked):
    """Whether a cited help record owes a `- tried:` line. Not held, so older records stay
    usable: a version this session already asked, and a record naming another session."""
    if read_decision_kind(path) != 'help' or read_tried(path):
        return False
    return not already_asked and read_decision_session(path) in (None, record['session_id'])


def stop_check(record, payload):
    """Why the questions this Stop asks should hold it, or None when they pass."""
    message = payload['last_assistant_message']
    tag = question_tag(message)
    identifiers = question_identifiers(message)
    problems = []
    if not identifiers:
        problems.append('沒有寫出題號與版本')
    decisions = Path(record['decisions_path'])
    if not decisions.is_dir():
        raise ValueError(f'待決目錄不存在：{decisions}')
    panel = panel_module()
    questions_path = own_questions_path(panel, record)
    # Another controller's broken record is theirs to fix; ours and unowned ones block.
    foreign = panel_module('questions').foreign_decision_ids(
        questions_path, decisions, record['session_id'])
    statuses = {}
    for path in sorted(decisions.glob('*.md')):
        status = read_decision_status(path)
        statuses[path.stem] = status
        if status.error and (path.stem not in foreign
                             or any(path.stem == identifier for identifier, _ in identifiers)):
            problems.append(f'{path.name}：讀不出狀態（{status.error}）')
    announced = announced_questions(record)
    for identifier, revision in sorted(identifiers):
        status = statuses.get(identifier)
        if status is None:
            problems.append(f'{identifier} r{revision}：沒有待決紀錄')
        elif status.error is None and status.status != 'pending':
            problems.append(f'{identifier} r{revision}：紀錄不是 pending')
        if status is not None and owes_tried(decisions / f'{identifier}.md', record,
                                             (identifier, revision) in announced):
            problems.append(f'{identifier} r{revision}：求助題的紀錄缺 `- tried:` 行或值為空；'
                            '先用手上的遠端能力試過，寫明試過什麼與結果'
                            '（答案只在使用者帳號或裝置時寫明理由）')
        if status is not None:
            advisor_error = read_advisor_error(decisions / f'{identifier}.md')
            if advisor_error:
                problems.append(f'{identifier} r{revision}：{advisor_error}')
            else:
                consensus_error = read_spec_consensus_error(decisions / f'{identifier}.md', message)
                if consensus_error:
                    problems.append(f'{identifier} r{revision}：{consensus_error}')
    if questions_path is not None:
        questions = read_questions(questions_path)
        for identifier, revision in sorted(identifiers):
            if waiting_question(questions, identifier, revision) is None:
                problems.append(f'{identifier} r{revision}：自己的面板缺少同版本待答題目')
        _, missing, inconsistent, unreadable, reverse = panel_module('questions').pending_question_gaps(
            questions_path, decisions, session_id=record['session_id'])
        problems.extend(f'{identifier}：遺漏檢查缺少面板題目' for identifier in missing)
        problems.extend(f'{identifier}：遺漏檢查不一致（{reason}）'
                        for identifier, reason, _ in inconsistent)
        problems.extend(f'{identifier}：{reason}' for identifier, reason, _ in reverse)
        problems.extend(f'{path.name}：遺漏檢查讀不出狀態（{reason}）'
                        for path, reason in unreadable
                        if path.stem not in statuses or not statuses[path.stem].error)
    if not problems:
        # The tag line decides; headings count only when the tag line names no question.
        listed = set(listed_questions(message))
        if listed <= announced:
            names = '、'.join(f'{identifier} r{revision}'
                              for identifier, revision in sorted(listed))
            return (
                f'LAT {tag} 檢查未通過：最後一行只列出 {names}，已在先前訊息問過，版本沒變。'
                '這則有新題或改版時，把它的題號寫進最後一行；沒有時改以 `NO REPLY: ` 開頭，'
                '題目仍待答，側欄會持續顯示。')
        return None
    return f'LAT {tag} 檢查未通過：' + '；'.join(problems) + (
        '。Spec 確認題先更新 Spec 共識 → 跑檢查工具 → 確認題寫明共識版本。補做順序：寫待決紀錄 → 諮詢參謀或註明例外 → 寫入面板（已綁定時） → 遺漏檢查 → 依聊天提問格式重新提問。')


def unattended_lat(record):
    return session_path(record['workspace'], record['session_id']).parent.parent


def draft_time(draft):
    """When the draft was written (UTC), or None when it has no usable goal or time."""
    if not isinstance(draft, dict) or not isinstance(draft.get('goal'), str) \
            or not draft['goal'].strip() or not isinstance(draft.get('done'), list):
        return None
    try:
        moment = datetime.fromisoformat(str(draft.get('at')).replace('Z', '+00:00'))
    except ValueError:
        return None
    return moment.astimezone(timezone.utc) if moment.tzinfo else None


def rows_added_after(ledger_path, moment):
    """(id, ticket) of the ledger rows added after `moment`; an unreadable ledger has none
    here (the delivery check reports it). Ledger times have whole seconds, so a row added in
    the same second as the draft counts as after it: a row is never missed, at the cost of
    extra reminders while the draft was last rewritten in the second the row was added."""
    ledger = ledger_module()
    store = ledger.Store(Path(ledger_path))
    try:
        with ledger.locked(store, exclusive=False):
            items = ledger.load(store)[0]['items']
    except (ledger.Failure, OSError):
        return []
    floor = moment.replace(microsecond=0)
    return [(item['id'], str(item.get('ticket', ''))) for item in items
            if any(entry['action'] == 'add' and ledger.loads_time(entry['at']) >= floor
                   for entry in item['history'])]


# ASCII only: Unicode \w would swallow CJK prose written right before `owner/repo#N`.
DRAFT_TICKET = re.compile(
    r'(?:(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+))?#([0-9]+)(?![0-9])')
NUMBERED_TICKET = re.compile(r'(?:[\w.-]+/[\w.-]+)?#\d+')


def draft_ticket_keys(text, default_repo):
    """Every `#N` / `owner/repo#N` in the draft's text as `owner/repo#N` (a bare number
    belongs to `default_repo`, like in the ledger's own ticket keys)."""
    return {f'{repo or default_repo or ""}#{number}'
            for repo, number in DRAFT_TICKET.findall(text)}


def uncovered_rows(rows, draft, workspace):
    """The (id, ticket) rows whose ticket the draft's goal and done text does not name: all of
    a row's numbered tickets must be in it; a text ticket must appear verbatim."""
    ledger = ledger_module()
    default_repo = tracker_module().tracker_repo(workspace)
    text = '\n'.join([draft['goal'], *map(str, draft['done'])])
    named = draft_ticket_keys(text, default_repo)
    missing = []
    for row, ticket in rows:
        for key in ledger.ticket_keys(ticket, default_repo):
            covered = key in named if NUMBERED_TICKET.fullmatch(key) else key in text
            if not covered:
                missing.append((row, ticket))
                break
    return missing


def draft_stop_check(record):
    """(hold reason, note) for the round's goal draft; either may be None.

    Attended (no unattended grant in effect, pending goal included): never a hold; with no
    usable draft one note line, a stale draft says nothing. Grant in effect: hold only for
    ledger rows added at or after the draft whose ticket the draft's goal and done text do
    not name (#674)."""
    if legacy_record(record):
        return None, None
    result = unattended_module().snapshot(unattended_lat(record), record['session_id'])
    if not result['round_active']:
        return None, None
    draft = result['draft']
    written = draft_time(draft)
    command = draft_command(record['workspace'])
    if result['state'] != 'active':
        if written is not None:
            return None, None
        return None, ('LAT 提醒：本輪還沒有可用的目標草稿（沒寫過或讀不出），看板「開啟無人模式」表單沒有內容可預填。'
                      f'依使用者的話擬出目標與做完條件，執行 `{command}`（草稿不是授權）。')
    if written is None or not record.get('ledger_path'):
        return None, None
    missing = uncovered_rows(rows_added_after(record['ledger_path'], written), draft,
                             record['workspace'])
    if not missing:
        return None, None
    rows = '、'.join(f'第 {row} 列（票：{ticket or "空白"}）' for row, ticket in missing)
    return (f'LAT 目標草稿檢查未通過：無人授權生效中，工作總表在草稿寫入後新增的{rows}沒有寫在草稿的目標或做完條件裡。'
            f'把這些工作補進草稿的目標或做完條件，用新內容執行 `{command}`；做完再照原樣結束回合。'), None


def parked_stop_check(record):
    """Why this Stop should be held for a `- status: parked` record of this session written
    after the round's first grant version started: since #661 an item that must wait for the
    user is asked with `question ask` like in attended mode. Older parked records (an earlier
    round, or before the grant) still work and are never held."""
    if legacy_record(record):
        return None
    decisions = Path(record['decisions_path'])
    if not decisions.is_dir():
        return None
    unattended, lat = unattended_module(), unattended_lat(record)
    number = unattended.snapshot(lat, record['session_id'])['round']
    versions, _ = unattended.read_grant(lat, record['session_id'], number)
    if not versions:
        return None
    started = datetime.fromisoformat(versions[0]['started_at'])
    found = []
    for path in sorted(decisions.glob('*.md')):
        try:
            if read_decision_status(path).status != PARKED or \
                    read_decision_session(path) != record['session_id']:
                continue
            # Content time, not inode change time: a rename or chmod of an old record must
            # not make it look new.
            written = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
        except (OSError, UnicodeDecodeError):
            continue  # the DECIDE check and the omission check report unreadable records
        if written >= started:
            found.append(path.stem)
    if not found:
        return None
    return (f'LAT 擱置紀錄檢查未通過：{"、".join(found)} 是無人授權期間新寫的 `- status: parked`。'
            '要使用者決定的事改用 `question ask` 發待決題（狀態 pending，參謀行沿用原本的參謀結論或例外類別），'
            '以 `DECIDE:` 提問，只停住相依的工作；做法見 references/unattended.md「要問使用者的事」。')


def delegated_seen_path(record):
    return unattended_lat(record) / 'unattended' / f'{record["session_id"]}-delegated-seen.json'


def first_seen(seen, path):
    """When this content of a delegated record first appeared: remembered from an earlier turn
    end, else the file's inode change time, which a writer cannot set back (unlike the record's
    own decided-at; the kernel's coarse file clock can only make it read a few ms early, never
    late). Changed content counts as a new record."""
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    entry = seen.get(path.stem)
    if not (isinstance(entry, dict) and entry.get('sha') == digest):
        moment = datetime.fromtimestamp(path.stat().st_ctime, timezone.utc)
        entry = seen[path.stem] = dict(sha=digest, at=moment.isoformat())
    return datetime.fromisoformat(entry['at'])


def delegated_stop_check(record):
    """Why this Stop should be held for delegated decision records of this session, or None.

    Each record is checked against the grant version it cites, at the time it says it was
    made, so a record made while its version was in effect keeps passing after the grant ends;
    a record that first appears after its version ended is held whatever time it claims
    (first_seen). Another session's records are its own controller's.
    """
    decisions = Path(record['decisions_path'])
    if not decisions.is_dir():
        return None
    unattended = sent = None
    held = []
    seen_path = delegated_seen_path(record)
    try:
        seen = json.loads(seen_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        seen = {}
    seen = seen if isinstance(seen, dict) else {}
    before = copy.deepcopy(seen)
    for path in sorted(decisions.glob('*.md')):
        try:
            status = read_decision_status(path).status
        except (OSError, UnicodeDecodeError):
            continue  # the DECIDE check and the omission check report unreadable records
        if status not in DELEGATED or read_decision_session(path) not in (
                None, record['session_id']):
            continue
        if unattended is None:
            unattended = unattended_module()
            sent = sent_question_paths(record)
        problems, grant = delegated_record_problems(path, status)
        if grant is not None:
            lat, now = unattended_lat(record), datetime.now(timezone.utc)
            if grant.decided_at > now:
                problems.append(f'作成時間 {grant.decided_at.isoformat()} 晚於現在')
            else:
                reason, version = unattended.version_problem(
                    lat, record['session_id'], grant.version, grant.decided_at, grant.round)
                if version is None:
                    problems.append(f'引用的授權 r{grant.round} v{grant.version} 不存在')
                elif reason:
                    problems.append(f'作成時間不在授權 r{grant.round} v{grant.version} 的生效期間'
                                    f'（{reason}）')
                elif not version['scope'][DELEGATED[status][1]]:
                    label = unattended.SCOPE_LABELS[DELEGATED[status][1]]
                    problems.append(f'授權 r{grant.round} v{grant.version} 沒有勾選「{label}」')
                if version is not None and version['ended_at'] and not reason:
                    appeared = first_seen(seen, path)
                    if appeared >= datetime.fromisoformat(version['ended_at']):
                        problems.append(f'紀錄在授權 r{grant.round} v{grant.version} 結束'
                                        f'（{version["ended_at"]}）後才出現（{appeared.isoformat()}），'
                                        '結束後不能再新增代決')
                else:
                    first_seen(seen, path)
        if question_sent(record['session_id'], sent, path.stem):
            problems.append('這題已問過使用者，只有真人答覆能解除，不能寫成代決')
        if problems:
            held.append(f'- {path.stem}（{status}）：' + '；'.join(problems))
    if seen != before:
        try:
            write_json_atomic(seen_path, seen)
        except (OSError, ValueError) as error:
            print(f'lat-session: could not save {seen_path} ({error})', file=sys.stderr)
    if not held:
        return None
    return ('LAT 代決紀錄檢查未通過：\n' + '\n'.join(held) + '\n依 references/unattended.md '
            '「代決紀錄」補正；不屬參謀可代決的、或兩位參謀不一致的，改用 `question ask` 發待決題問使用者。')


def edited_paths(payload):
    """The files a PostToolUse file-tool call wrote: Claude's `file_path`, or the paths in a
    Codex apply_patch's patch text, relative paths taken from the hook's cwd."""
    tool_input = payload.get('tool_input')
    if not isinstance(tool_input, dict):
        return []
    command = tool_input.get('command')
    command = '\n'.join(map(str, command)) if isinstance(command, list) else str(command or '')
    names = [str(tool_input.get('file_path') or ''), *PATCH_PATH.findall(command)]
    return [Path(payload['cwd'], name.strip()) for name in names if name.strip()]


def wrote_decision_record(record, payload):
    """Whether this file-tool call wrote a Markdown file in the controller's decisions folder."""
    decisions = Path(record['decisions_path']).resolve()
    return any(path.suffix == '.md' and path.resolve().parent == decisions
               for path in edited_paths(payload))


def refresh_review_before_command(record):
    """Rebuild this round's review: right after the controller writes a decision record with
    its editor (PostToolUse) and, as the fallback where a client has no such hook, before each
    of its shell commands (PreToolUse); the tools that write other items refresh it
    themselves. A no-op in a round without a grant; a failure only warns."""
    try:
        unattended = unattended_module()
        unattended.refresh_review(unattended_lat(record), record['session_id'])
    except Exception as exc:  # noqa: BLE001 - never block the command
        print(f'LAT review not updated: {exc}', file=sys.stderr)


def refresh_review_at_stop(record):
    """Rebuild this round's review at every turn end; it never holds the Stop."""
    unattended_module().refresh_review(unattended_lat(record), record['session_id'])


def done_stop(record, message):
    """Whether this Stop is a DONE: turn end of a controller with a work ledger."""
    lines = [line for line in message.splitlines() if line.strip()]
    return bool(record.get('ledger_path') and lines and lines[-1].startswith('DONE:'))


def ledger_stop_check(record, message):
    """Why a DONE Stop should be held for an unfinished ledger, or None."""
    if not done_stop(record, message):
        return None
    state, text = ledger_check(record['ledger_path'])
    if state == 'ok':
        return None
    if state == 'fail':
        return ('LAT 交付檢查未通過：工作總表還有未結案或缺證據的工作項。\n' + text
                + '\n補做（結案並附證據，或由主控取消並寫原因）後再照原樣結束回合。')
    repair = ledger_repair(record['ledger_path'])
    fix = f'先執行 `{repair}` 修復' if repair else '總表與流水帳都無法修復，向使用者回報'
    return f'LAT 交付檢查未通過：工作總表無法讀取（{text}）。{fix}，再照原樣結束回合。'


# ---- retro before delivery (#623) ------------------------------------------------------
# A round where something went wrong gets a /retro before DONE: and deactivate pass.
RETRO_CONDITIONS = dict(problem='工作總表有問題紀錄', reopen='定版後被甲、乙級發現重開',
                        park='有擱置的列', nudge='停住監控送過催促')


def round_nudges(record):
    """Evidence lines for each urging nudge this controller's watcher delivered since the
    round began, from the watch log that never rotates."""
    watch = watch_module()
    path = shared_lat_dir(record['workspace']) / 'watch' / record['hcom_name'] / watch.NUDGE_LOG
    started = record.get('started_at_utc')
    since = datetime.fromisoformat(started).timestamp() if started else 0
    try:
        lines = path.read_text(errors='replace').splitlines()
    except FileNotFoundError:
        return []
    found = []
    for number, line in enumerate(lines, 1):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and isinstance(entry.get('at'), (int, float)) \
                and entry['at'] >= since and isinstance(entry.get('nudges'), list):
            found += [f'催促 {entry.get("agent")}（{kind}，{path} 第 {number} 行）'
                      for kind in entry['nudges']]
    return found


def retro_triggers(record):
    """This round's retro triggers as [(condition, evidence)]; empty when nothing went wrong.
    Raises ValueError when the ledger, the problem log or a watch log cannot be read."""
    module = ledger_module()
    ledger = Path(record['ledger_path'])
    try:
        doc = module.read_only(argparse.Namespace(ledger=ledger))
        problems = module.read_problems(doc)
        triggers = [('problem', f'{pid} {problem.get("ticket")} {problem.get("stage")} '
                                f'{problem.get("level")}：{problem.get("text")}'
                                f'（{module.problems_path(doc)}）')
                    for pid, problem in problems.items()
                    if problem.get('stage') != 'review' and problem.get('ledger')
                    and Path(problem['ledger']).resolve() == ledger.resolve()]
        for row in doc['items']:
            label = f'列 {row["id"]}（{row["ticket"]}）'
            if row['stage'] == 'impl':
                triggers += [('reopen', f'{label}定版審查 {review["id"]} 有甲／乙級發現 '
                                        f'{"、".join(review.get("problems", []))}（{ledger}）')
                             for review, blocking in module.blocking_reviews(doc, row, True)
                             if blocking]
            parks = [entry for entry in row['history'] if entry.get('action') == 'park']
            if parks:
                triggers.append(('park', f'{label}擱置：{parks[-1].get("reason")}（{ledger}）'))
        triggers += [('nudge', text) for text in round_nudges(record)]
    except (module.Failure, OSError) as exc:
        raise ValueError(str(exc)) from exc
    return triggers


def retro_command(record, *extra):
    return shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()),
                       'retro-done', '--client', record['client'], '--workspace',
                       record['workspace'], *extra])


def retro_block(record, triggers):
    """The refusal text naming the hit conditions and what to do."""
    hits = '\n'.join(f'- {RETRO_CONDITIONS[condition]}：{evidence}'
                     for condition, evidence in triggers)
    done = retro_command(record, '--by', '<回顧 Agent 的 HCOM 名稱>', '--summary', '<retro-log 摘要>')
    skip = retro_command(record, '--skip-retro', '--reason', '<原因>')
    return ('LAT 交付回顧未完成：本輪出過事，交付前要跑 retro 並記錄。命中的條件：\n' + hits
            + '\n要做的事分兩步：\n'
            '1. 你依 /hcom-spawn-legacy 派一個與你不同家的模型（你是 Claude 就派 Codex，反之亦然），'
            f'當回顧 Agent；回顧 Agent 對本主控 session（{record["client"]} {record["session_id"]}）跑 /retro，'
            '再以 /retro-log-legacy 流程模式記錄（要開票的問題照它的規則開票標 needs-triage），'
            '然後把摘要、新開 issue 與反饋庫條目編號回報給你；回顧 Agent 不執行下面的登記指令。\n'
            f'2. 你（原主控）：收到回報後，在自己的對話執行 `{done} [--issue <owner/repo#N> …] '
            '[--entry "retro #N" …]` 登記完成（--by 填回顧 Agent，不能是你自己），再照原樣重試。\n'
            f'確定不跑時執行 `{skip}`（原因寫進本輪紀錄與交付回報）。')


def retro_text(retro):
    """One line for the delivery report: the recorded retro or its skip reason."""
    if retro.get('skipped'):
        return f'本輪略過 retro：{retro["reason"]}'
    return (f'本輪 retro 已由 {retro["by"]} 完成：{retro["summary"]}；新開 issue：'
            f'{"、".join(retro["issues"]) or "無"}；反饋庫條目：{"、".join(retro["entries"]) or "無"}')


def retro_stop_check(record, message):
    """(hold reason or None, note or None) for a DONE Stop of a round that needs a retro."""
    if not done_stop(record, message):
        return None, None
    if record.get('retro'):
        return None, retro_text(record['retro'])
    triggers = retro_triggers(record)
    return (retro_block(record, triggers) if triggers else None), None


def retro_gate(record, args):
    """Check the retro at deactivate; records --skip-retro and returns a note to print or None."""
    if args.skip_retro:
        record['retro'] = dict(at=datetime.now(timezone.utc).isoformat(), skipped=True,
                               reason=args.reason)
        return retro_text(record['retro'])
    if record.get('retro'):
        return retro_text(record['retro'])
    lenient = args.force_unfinished or args.successor
    try:
        triggers = retro_triggers(record)
    except ValueError as exc:
        if lenient:
            return f'LAT 提醒：本輪 retro 觸發條件讀不出（{exc}），未檢查。'
        raise ValueError(f'本輪 retro 觸發條件讀不出，拒絕停用：{exc}\n修好後重跑，或加 '
                         '`--skip-retro --reason "<原因>"` 略過。') from exc
    if not triggers:
        return None
    if lenient:
        names = '、'.join(dict.fromkeys(RETRO_CONDITIONS[condition] for condition, _ in triggers))
        return f'LAT 提醒：本輪出過事（{names}）但沒有 retro 紀錄；強制結束或換班不擋。'
    raise ValueError(retro_block(record, triggers))


def retro_done(args):
    """Record this round's retro (or its skip) in the active controller record."""
    fields = dict(by=(args.by or '').strip(), summary=(args.summary or '').strip())
    reason = (args.reason or '').strip()
    if args.skip_retro:
        if not reason:
            raise ValueError('--skip-retro needs a non-empty --reason; record unchanged')
        if any(fields.values()) or args.issue or args.entry:
            raise ValueError('--skip-retro goes only with --reason; record unchanged')
        retro = dict(skipped=True, reason=reason)
    else:
        if reason:
            raise ValueError('--reason only goes with --skip-retro; record unchanged')
        missing = [f'--{key}' for key, value in fields.items() if not value]
        if missing:
            raise ValueError(f'{" and ".join(missing)} required; record unchanged')
        retro = dict(fields, issues=[item.strip() for item in args.issue or [] if item.strip()],
                     entries=[item.strip() for item in args.entry or [] if item.strip()])
    workspace = args.workspace.resolve(strict=True)
    sid = session_id(os.environ.get(SESSION_ENV[args.client]))
    path = session_path(workspace, sid)
    _, lock_path, _ = watcher_paths(dict(workspace=str(workspace), session_id=sid))
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        original = current_bytes(path)
        record = read_json(path)
        expected = dict(client=args.client, session_id=sid, role='orchestrator',
                        workspace=str(workspace), status='active')
        if any(record.get(key) != value for key, value in expected.items()):
            raise ValueError('No active controller record of this session; record unchanged')
        name = record['hcom_name']
        if not args.skip_retro and (same_controller(fields['by'], name)
                                    or same_controller(name, fields['by'])):
            raise ValueError(f'--by {fields["by"]} is this controller; the retro must be run by '
                             'another agent of a different model family; record unchanged')
        record['retro'] = dict(at=datetime.now(timezone.utc).isoformat(), **retro)
        write_json_atomic(path, record, expected=original)
    print(retro_text(record['retro']))


def watch_module():
    spec = importlib.util.spec_from_file_location('lat_watch', WATCH_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def watch_command(record, subcommand, *args):
    """A runnable lat-watch command line for this controller."""
    script = Path(record['skill_dir']) / 'scripts/lat-watch.py'
    return shlex.join(['uv', 'run', '--no-project', 'python', str(script), subcommand,
                       '--workspace', record['workspace'], '--agent', record['hcom_name'],
                       *args])


def undeclared_wait_check(record, message):
    """Why a NO REPLY Stop should be held for a missing wait or alarm, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    if not lines or not lines[-1].startswith('NO REPLY:'):
        return None
    watch = watch_module()
    declaration, _ = watch.read_wait(watch.wait_path(record['workspace'], record['hcom_name']))
    if declaration and declaration.get('active', True):
        return None
    command = watch_command(record, 'wait', '--for-pending', '--for-my-agents',
                            '--reason', '<一句原因>')
    return ('LAT 等待檢查未通過：這則以 `NO REPLY:` 結尾，但你沒有有效的等待或鬧鐘聲明'
            '（等待對象全部回過訊息會使聲明自動失效，也可能是尚未宣告）。沒有聲明時監控不會保溫。'
            f'若仍在等，先執行 `{command}`（另有對象加 `--for <名稱>`，定時喚醒改用 `alarm`），再照原樣結束回合；'
            '真的不需要聲明就直接照原樣結束回合。')


# Wording in a `NO REPLY:` summary line that asks the user to act (#813): `請…` opening a
# clause, alone or after a "now / next" adverb (elsewhere mid-clause `請你` is mostly a plan, as
# in 審完會請你確認), `告訴我` not yet happened, or waiting on you and not negated.
USER_REQUEST = re.compile(
    r'(?:^|[，。；：！？、,;:!?（(])\s*(?:現在|目前|下一步|接下來|另外|所以|因此|麻煩|也|先)?請(?:你|您|把|核准|回覆|確認|看過|看完|到|在(?!請)|先|有空|用手機)'
    r'|請告訴我|(?<![會已])告訴我'
    r'|(?<!沒有)(?<!沒)(?<!不需要)(?<!不需)(?<!不用)(?<!不必)(?<!無需)(?:等|待)[你您][^，。；,;]{0,6}?(?:看|確認|回覆|回答|答|核准|決定|選|處理|解鎖)')


# The question and masks come from experiment #957. Keep this block in sync with LAT 2.
DECISION_MODEL = 'liquid/d1.3-20261210'
DECISION_TIMEOUT = 2
DECISION_QUESTION = {
    'type': 'noul',
    'instructions': (
        'The text is a status message (Traditional Chinese or English) from an AI agent to its user. '
        '你 / 您 / 使用者 / you is the user. Is something waiting right now for the user to act or '
        'answer, without an issued question ID being given for it?'
    ),
    'criteria': {
        'true': (
            'Right now the user has to do or answer something: log in, scan, tap, unlock, approve a '
            'request, supply data, choose, confirm, reply, or try something and report back. Also true '
            'if this appears only in one sentence of a longer report, if other work continues meanwhile, '
            'or if it says an unnamed question is still open (e.g. 那一題仍待答, 四題等你回答). Ticket '
            'numbers (#123) and pd request numbers (請求 #14) are not question IDs.'
        ),
        'false': (
            'It waits for agents, advisors, reviewers, tests, timers or other people; or the user will '
            'be asked only later (審完再請你確認, 會請你決定, 好了請你核准); or an advisor merely suggests '
            'asking; or the user already answered; or it is optional; or nothing is needed; or the wait '
            'on the user names an issued question ID (e.g. D149, q9, HEMU-776-CLAUDE, zohona-test-adc).'
        ),
    },
}
DECISION_PASSWORD_FIELD = r'(?:password|passwd|pwd|密碼|口令|驗證碼|PIN)'
DECISION_TOKEN_FIELD = r'(?:secret|token|api[_ -]?key|金鑰)'
DECISION_FIELD_SEPARATOR = r'["`\']?[ \t]*(?:[:=：＝]|是|為)\s*'
DECISION_QUOTED_VALUE = r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)'''
DECISION_MASKS = [
    (re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)', re.S),
     '[MASKED-KEY]'),
    (re.compile(r'(?<![A-Za-z0-9_])(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|glpat|hf|AIza|AKIA|ya29|eyJ)'
                r'[-_A-Za-z0-9.]{12,}'), '[MASKED-TOKEN]'),
    (re.compile(r'(?i)(bearer[^\S\n]+)[A-Za-z0-9._~+/=-]+'), r'\1[MASKED]'),
    # A labeled, unquoted passphrase can contain spaces. Mask the rest of its clause.
    (re.compile(rf'''(?i)({DECISION_PASSWORD_FIELD}(?:{DECISION_FIELD_SEPARATOR}|[ \t]*(?=["'`])))'''
                rf'(?:{DECISION_QUOTED_VALUE}|[^\r\n，。；、）)]+)'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_PASSWORD_FIELD}[ \t]+)'
                r'(?=[!-~]*[0-9!@$%^*_=+?])[!-~]+'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_TOKEN_FIELD}(?:{DECISION_FIELD_SEPARATOR}|[ \t]*))'
                rf'{DECISION_QUOTED_VALUE}'), r'\1[MASKED]'),
    (re.compile(rf'(?i)({DECISION_TOKEN_FIELD}{DECISION_FIELD_SEPARATOR})'
                r'[^\s`"\'，。；、）)]+'), r'\1[MASKED]'),
    (re.compile(r'(https?://)[^/\s:@]+:[^/\s@]+@'), r'\1[MASKED]@'),
    (re.compile(r'([?&](?:key|token|k|s|sig|secret|code|auth)=)[^&\s)]+', re.I), r'\1[MASKED]'),
    (re.compile(r'(?<![A-Za-z0-9_/.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])'
                r'(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_/.-])'), '[MASKED-TOKEN]'),
    (re.compile(r'(?<![A-Za-z0-9])[0-9a-f]{48,}(?![A-Za-z0-9])', re.I), '[MASKED-HEX]'),
    (re.compile(r'(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.]+'), '[EMAIL]'),
]


def decision_key():
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    path = config / 'lat/openrouter.env'
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK),
                   encoding='utf-8') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError
        line = stream.read(1024).strip()
    match = re.fullmatch(r'OPENROUTER_API_KEY=([A-Za-z0-9._~+/=-]{1,512})', line)
    if not match:
        raise ValueError
    return match[1]


class NoDecisionRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_decision(request, result):
    try:
        opener = urllib.request.build_opener(NoDecisionRedirect)
        with opener.open(request, timeout=DECISION_TIMEOUT) as response:
            if response.status != 200:
                result.put((None, None, 'http_error'))
                return
            data = json.loads(response.read(64 * 1024))
        probability = data['answers']['q']['noul']
        if type(probability) not in (int, float) or not 0 <= probability <= 1:
            raise ValueError
        usage = data.get('usage')
        cost = usage.get('cost') if isinstance(usage, dict) else None
        if type(cost) not in (int, float) or not 0 <= cost < float('inf'):
            cost = None
        result.put((probability, cost, None))
    except urllib.error.HTTPError as error:
        error.close()
        result.put((None, None, 'http_error'))
    except urllib.error.URLError as error:
        reason = 'timeout' if isinstance(error.reason, TimeoutError) else 'network_error'
        result.put((None, None, reason))
    except TimeoutError:
        result.put((None, None, 'timeout'))
    except (OSError, http.client.HTTPException):
        result.put((None, None, 'network_error'))
    except (KeyError, TypeError, ValueError, RecursionError):
        result.put((None, None, 'invalid_response'))


def log_decision(probability=None, cost=None, latency_ms=None, fallback=None):
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state')
    path = state / 'lat/noreply-decisions.jsonl'
    row = dict(ts=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
               model=DECISION_MODEL, probability=probability, cost=cost, latency_ms=latency_ms)
    if fallback:
        row['fallback'] = fallback
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(row) + '\n')
    except OSError:
        pass


def decision_probability(message):
    try:
        key = decision_key()
    except FileNotFoundError:
        log_decision(fallback='missing_key')
        return None
    except (OSError, ValueError):
        log_decision(fallback='invalid_key')
        return None

    state = message.strip().replace(key, '[MASKED]')
    for pattern, replacement in DECISION_MASKS:
        state = pattern.sub(replacement, state)
    data = dict(model=DECISION_MODEL, state=state[-4000:], questions={'q': DECISION_QUESTION},
                provider={'data_collection': 'deny'})
    request = urllib.request.Request(
        'https://openrouter.ai/api/v1/decisions',
        data=json.dumps(data).encode(),
        headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},
        method='POST',
    )

    # A socket timeout is per operation. Bound the hook's wait across DNS, connect and reads.
    result = Queue(maxsize=1)
    started = time.monotonic()
    Thread(target=request_decision, args=(request, result), daemon=True).start()
    try:
        remaining = max(0, DECISION_TIMEOUT - (time.monotonic() - started))
        probability, cost, fallback = result.get(timeout=remaining)
    except Empty:
        probability, cost, fallback = None, None, 'timeout'
    log_decision(probability, cost, round((time.monotonic() - started) * 1000), fallback)
    return probability


def names_own_pending_question(record, text):
    """Whether the text names a pending question this controller may cite."""
    decisions = Path(record['decisions_path'])
    named = [path for path in sorted(decisions.glob('*.md'))
             if re.search(rf'(?<![A-Za-z0-9_.-]){re.escape(path.stem)}(?![A-Za-z0-9_-]|\.[A-Za-z0-9])',
                          text)]
    if not named:
        return False
    foreign = panel_module('questions').foreign_decision_ids(
        own_questions_path(panel_module(), record), decisions, record['session_id'])
    return any(path.stem not in foreign and read_decision_status(path).status == 'pending'
               and read_decision_session(path) in (None, record['session_id'])
               for path in named)


def unasked_request_check(record, message):
    """Why a NO REPLY Stop should be held for asking the user without a question, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    if not lines or not lines[-1].startswith('NO REPLY:'):
        return None
    summary = lines[-1].removeprefix('NO REPLY:').strip()
    if names_own_pending_question(record, summary):
        return None
    probability = decision_probability(message)
    asks_user = USER_REQUEST.search(summary) if probability is None else probability >= 0.5
    if not asks_user:
        return None
    return ('LAT 求助檢查未通過：這則以 `NO REPLY:` 結尾，但訊息要使用者做事，使用者不會收到通知。'
            '要使用者行動時，用 `question ask` 發待決題（求助題加 `--help-question`），'
            '並以 `DECIDE: <題號> r<版本>` 結尾；'
            '已經問過的，在摘要行寫出仍待答的題號。其實不需要使用者做事就照原樣結束回合。')


def done_decision_check(record, message):
    """Why a DONE Stop should be held for an unannounced user action, or None."""
    lines = [line for line in message.splitlines() if line.strip()]
    if not lines or not lines[-1].startswith('DONE:'):
        return None
    if names_own_pending_question(record, message):
        return None
    probability = decision_probability(message)
    if probability is None or probability < 0.7:
        return None
    return ('LAT DONE 檢查未通過：這則以 `DONE:` 結尾，但訊息要使用者做事。'
            '要使用者行動時，先用 `question ask` 發待決題（求助題加 `--help-question`），'
            '再以 `DECIDE: <題號> r<版本>` 結尾；不需要使用者做事就照原樣結束回合。')


def background_wait_reason(record, background):
    """The hold reason when only background commands keep a NO REPLY turn waiting."""
    command = watch_command(record, 'alarm')
    return (f'LAT 等待檢查未通過：這則以 `NO REPLY:` 結尾，有背景指令 {", ".join(background)} 在跑，'
            '但沒有有效的等待或鬧鐘聲明；背景指令掛住時沒有人會叫醒你。'
            f"先執行 `{command} --pid <pid> --timeout <minutes> --reason '<一句原因>'`"
            '（`<pid>` 是背景程序的 PID，可用 `pgrep -af \'<指令片段>\'` 查並確認是哪一支；`<minutes>` 是最久要等的分鐘數），'
            '再照原樣結束回合。')


BACKGROUND_START = re.compile(r'Command running in background with ID: ([A-Za-z0-9_-]+)')
BACKGROUND_END = re.compile(
    r'<task-notification>\s*<task-id>([A-Za-z0-9_-]+)</task-id>(?:(?!</task-notification>).)*?'
    r'<status>(completed|failed|killed|stopped)</status>', re.S)


def record_texts(record):
    """The text pieces of one Claude transcript user record (message text and tool results)."""
    content = record.get('message', {}).get('content')
    if isinstance(content, str):
        return [content]
    texts = []
    for item in content if isinstance(content, list) else []:
        if not isinstance(item, dict):
            continue
        for value in (item.get('text'), item.get('content')):
            if isinstance(value, str):
                texts.append(value)
            elif isinstance(value, list):
                texts += [part['text'] for part in value
                          if isinstance(part, dict) and isinstance(part.get('text'), str)]
    return texts


def running_background_ids(payload):
    """IDs of Claude Code background commands started but not yet reported finished in the
    transcript; empty when the transcript is missing or unreadable (the plain check then applies)."""
    path = payload.get('transcript_path')
    if not isinstance(path, str) or not Path(path).is_absolute():
        return []
    running = {}
    try:
        with open(path, 'rb') as stream:
            for raw in stream:
                if b'background' not in raw and b'<task-id>' not in raw:
                    continue
                try:
                    record = json.loads(raw.decode('utf-8'))
                except ValueError:
                    continue
                if not isinstance(record, dict) or record.get('type') != 'user':
                    continue
                for text in record_texts(record):
                    for match in BACKGROUND_START.finditer(text):
                        running[match[1]] = True
                    for match in BACKGROUND_END.finditer(text):
                        running.pop(match[1], None)
    except (OSError, UnicodeDecodeError, AttributeError):
        return []
    return list(running)


def reports_path(record):
    return reports_directory() / f'{record["session_id"]}.jsonl'


def append_report(record, message):
    """Append one allowed Stop; the report log also guards the final record."""
    if legacy_record(record):
        return
    path = reports_path(record)
    directory = path.parent
    final = record['status'] in ENDED
    if final and not record.get('final_report_pending'):
        return
    round_number = len(record.get('history', [])) + 1
    lines = [line for line in message.splitlines() if line.strip()]
    match = re.fullmatch(r'(DECIDE|HELP|DONE|NO REPLY):[ \t]*(.*)', lines[-1]) if lines else None
    report = dict(time=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                  session_id=record['session_id'], hcom_name=record['hcom_name'],
                  client=record['client'], workspace=record['workspace'], round=round_number,
                  tag=match[1] if match else '', summary=match[2] if match else '',
                  message=message, final=final)
    if record.get('retro') and (final or report['tag'] == 'DONE'):
        report['retro'] = record['retro']
    if final and record.get('force_unfinished_reason'):
        report.update({key: record.get(key) for key in (
            'force_unfinished_reason', 'force_unfinished_saved_in', 'force_unfinished_check')})
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / f'{record["session_id"]}.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with path.open('a+b') as stream:
            if final:
                stream.seek(0)
                for line in stream:
                    try:
                        item = json.loads(line)
                    except (ValueError, UnicodeDecodeError):
                        continue
                    if (isinstance(item, dict) and item.get('round') == round_number
                            and item.get('final')):
                        os.fsync(stream.fileno())
                        return
            stream.seek(0, os.SEEK_END)
            if stream.tell():
                stream.seek(-1, os.SEEK_END)
                if stream.read(1) != b'\n':
                    stream.write(b'\n')
            stream.write((json.dumps(report, ensure_ascii=False) + '\n').encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())


def report_stop(record, payload):
    message = payload['last_assistant_message']
    if record['status'] == 'active':
        tag = question_tag(message)
        reasons, notes = [], []
        try:
            duty = missing_duty(record, message)
        except (OSError, ValueError) as exc:
            notes.append(f'LAT 職責檢查發生錯誤，未攔下：{exc}')
        else:
            if duty:
                reasons.append(duty)
        ledger = ledger_stop_check(record, message)
        tracker = tracker_warning(record) if done_stop(record, message) else ''
        if ledger:
            reasons.append(ledger + ('\n\n' + tracker if tracker else ''))
        elif tracker:
            notes.append(tracker)
        try:
            retro, retro_note = retro_stop_check(record, message)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 交付回顧檢查發生錯誤，未攔下：{exc}')
        else:
            if retro:
                reasons.append(retro)
            if retro_note:
                notes.append(retro_note)
        try:
            undeclared = undeclared_wait_check(record, message)
        except Exception as exc:  # noqa: BLE001 - a broken wait check never holds the Stop
            notes.append(f'LAT 等待檢查發生錯誤，未攔下：{exc}')
        else:
            background = running_background_ids(payload) \
                if undeclared and record.get('client') == 'claude' else []
            if background:
                reasons.append(background_wait_reason(record, background))
            elif undeclared:
                reasons.append(undeclared)
        try:
            unasked = unasked_request_check(record, message)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 求助檢查發生錯誤，未攔下：{exc}')
        else:
            if unasked:
                reasons.append(unasked)
        try:
            done_decision = done_decision_check(record, message)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT DONE 檢查發生錯誤，未攔下：{exc}')
        else:
            if done_decision:
                reasons.append(done_decision)
        try:
            refresh_review_at_stop(record)
        except Exception as exc:  # noqa: BLE001 - a broken rebuild never holds the Stop
            notes.append(f'LAT 回顧更新發生錯誤，未攔下：{exc}')
        try:
            draft, draft_note = draft_stop_check(record)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 目標草稿檢查發生錯誤，未攔下：{exc}')
        else:
            if draft:
                reasons.append(draft)
            if draft_note:
                notes.append(draft_note)
        try:
            parked = parked_stop_check(record)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 擱置紀錄檢查發生錯誤，未攔下：{exc}')
        else:
            if parked:
                reasons.append(parked)
        try:
            delegated = delegated_stop_check(record)
        except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
            notes.append(f'LAT 代決紀錄檢查發生錯誤，未攔下：{exc}')
        else:
            if delegated:
                reasons.append(delegated)
        if tag == 'HELP':
            reasons.append(RETIRED_HELP)
        if tag:
            try:
                reason = stop_check(record, payload)
            except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
                notes.append(f'LAT {tag} 檢查發生錯誤，未攔下：{exc}')
            else:
                if reason:
                    reasons.append(reason)
            try:
                reason, reminders = preauth_stop_check(record, message)
            except Exception as exc:  # noqa: BLE001 - a broken recheck never holds the Stop
                notes.append(f'LAT 預先授權重查發生錯誤，未攔下：{exc}')
            else:
                if reason:
                    reasons.append(reason)
                notes += reminders
            try:
                reason, reminders = preauth_ask_stop_check(record, message)
            except Exception as exc:  # noqa: BLE001 - a broken recheck never holds the Stop
                notes.append(f'LAT 免諮詢 preauth-ask 重查發生錯誤，未攔下：{exc}')
            else:
                if reason:
                    reasons.append(reason)
                notes += reminders
            try:
                reason, reminders = exempt_basis_stop_check(record, message)
            except Exception as exc:  # noqa: BLE001 - a broken check never holds the Stop
                notes.append(f'LAT 免諮詢依據核對發生錯誤，未攔下：{exc}')
            else:
                if reason:
                    reasons.append(reason)
                notes += reminders
        # Hold only the first Stop of a turn; later ones pass with a visible warning.
        if reasons and not payload.get('stop_hook_active'):
            print(json.dumps({'decision': 'block', 'reason': '\n\n'.join(reasons)},
                             ensure_ascii=False))
            return
        notes += [reason + ' 本回合已繼續過，不再攔下。' for reason in reasons]
        # A passing or released question message shows its questions after the message.
        shown, warning = question_delivery(record, message) if tag else ('', '')
        text = '\n\n'.join(part for part in (shown, warning, *notes) if part)
        if text:
            print(json.dumps({'systemMessage': text}, ensure_ascii=False))
    try:
        append_report(record, message)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        print(f'LAT report warning: {exc}', file=sys.stderr)


CLAUDE_LAT_COMMAND = '<command-name>/lat</command-name>'
CLAUDE_LEGACY_COMMAND = '<command-name>/lat-legacy</command-name>'
CODEX_LAT_NAME = '<name>lat</name>'
CODEX_LEGACY_NAME = '<name>lat-legacy</name>'
CODEX_LAT_SKILL = re.compile(r'\s*<skill>\s*' + r'<name>lat(?:-legacy)?</name>')
# Raw-line prefilter: every line invoked_lat can accept contains one of these.
SCAN_RETENTION = 30 * 86400
SCAN_CLEANUP_INTERVAL = 86400
LAT_MARKERS = dict(claude=(CLAUDE_LAT_COMMAND, CLAUDE_LEGACY_COMMAND, '"Skill"'),
                   codex=(CODEX_LAT_NAME, CODEX_LEGACY_NAME))


def transcript_record(client, record):
    """Whether a parsed line has the shape of this client's transcript records."""
    if client == 'claude':
        return isinstance(record.get('type'), str) and 'sessionId' in record
    return isinstance(record.get('type'), str) and isinstance(record.get('payload'), dict)


def invoked_lat(client, record):
    """Whether one transcript record is the client calling up the LAT skill.

    Claude: the user's /lat command, or a Skill tool call for ``lat``/``<ns>:lat``.
    Codex: the ``<skill>`` block Codex injects when the user types ``$lat``.
    Reading SKILL.md with a tool leaves neither, so it never counts.
    """
    if client == 'claude':
        message = record.get('message')
        if not isinstance(message, dict):
            return False
        content = message.get('content')
        if record.get('type') == 'user':
            if isinstance(content, str):
                return CLAUDE_LAT_COMMAND in content or CLAUDE_LEGACY_COMMAND in content
            return isinstance(content, list) and any(
                isinstance(block, dict) and block.get('type') == 'text'
                and any(cmd in str(block.get('text', '')) for cmd in (CLAUDE_LAT_COMMAND, CLAUDE_LEGACY_COMMAND)) for block in content)
        if record.get('type') == 'assistant' and isinstance(content, list):
            for block in content:
                if (isinstance(block, dict) and block.get('type') == 'tool_use'
                        and block.get('name') == 'Skill' and isinstance(block.get('input'), dict)):
                    skill = block['input'].get('skill')
                    if isinstance(skill, str) and skill.rsplit(':', 1)[-1] in ('lat', 'lat-legacy'):
                        return True
        return False
    payload = record.get('payload')
    if (record.get('type') != 'response_item' or not isinstance(payload, dict)
            or payload.get('type') != 'message' or payload.get('role') != 'user'
            or not isinstance(payload.get('content'), list)):
        return False
    return any(isinstance(block, dict) and block.get('type') == 'input_text'
               and CODEX_LAT_SKILL.match(str(block.get('text', '')))
               for block in payload['content'])


def activation_directory():
    state = os.environ.get('XDG_STATE_HOME')
    base = Path(state) if state and Path(state).is_absolute() else Path.home() / '.local/state'
    return base / 'lat/activation'


def load_scan(path, transcript, status):
    """Where the last Stop stopped reading this transcript (`status`: its open file): `(offset, format confirmed)`."""
    try:
        saved = json.loads(path.read_text(encoding='utf-8'))
        offset = saved['offset']
        if (saved['path'] == str(transcript) and saved['inode'] == status.st_ino
                and type(offset) is int and 0 <= offset <= status.st_size
                and isinstance(saved['records'], bool)):
            return offset, saved['records']
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return 0, False


def save_scan(path, transcript, inode, offset, records):
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    # At most once a day, drop positions of sessions that went quiet (the report retention).
    marker = directory / '.cleanup'
    now = time.time()
    if not marker.exists() or now - marker.stat().st_mtime >= SCAN_CLEANUP_INTERVAL:
        for stale in directory.glob('*.json'):
            if now - stale.stat().st_mtime >= SCAN_RETENTION:
                stale.unlink(missing_ok=True)
        marker.touch()
        os.utime(marker, (now, now))
    write_json_atomic(path, dict(path=str(transcript), inode=inode, offset=offset,
                                 records=records), mode=0o600)


def lat_transcript(client, payload, sid):
    """Read the conversation's transcript; True when it shows the LAT skill was called up.

    Reads resume where the previous Stop for this session stopped, unless the file was
    replaced or shortened; a half-written last line is read again once it is complete.
    """
    path = payload.get('transcript_path')
    if path is None:
        path = panel_module('transcript').transcript_path(client, sid)
    elif not isinstance(path, str) or not Path(path).is_absolute():
        raise ValueError(f'transcript_path is not an absolute path: {path!r}')
    scan = activation_directory() / f'{client}-{sid}.json'
    # Transcripts can be large: parse lines until one confirms the format, then only marker lines.
    markers = LAT_MARKERS[client]
    with open(path, 'rb') as stream:
        status = os.fstat(stream.fileno())
        inode = status.st_ino
        offset, records = load_scan(scan, path, status)
        stream.seek(offset)
        for raw in stream:
            line = raw.decode('utf-8')
            if raw.endswith(b'\n'):
                offset += len(raw)
            if records and not any(marker in line for marker in markers):
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and transcript_record(client, record):
                records = True
                if invoked_lat(client, record):
                    return True
    if not records:
        raise ValueError(f'no transcript records in {path}')
    try:
        save_scan(scan, path, inode, offset, records)
    except (OSError, ValueError) as exc:
        print(f'LAT activation check warning: {exc}', file=sys.stderr)
    return False


def activation_check(client, payload, sid):
    """Block the Stop of a conversation started with the LAT skill that never activated."""
    if os.environ.get('HCOM_LAUNCHED_BY', '') not in ('', 'user') or payload.get('stop_hook_active'):
        return
    try:
        if not lat_transcript(client, payload, sid):
            return
    except (OSError, ValueError, TypeError, UnicodeDecodeError) as exc:
        print(f'LAT activation check warning: {exc}', file=sys.stderr)
        return
    recovery = SKILL_DIR / 'references/recovery.md'
    print(json.dumps({'decision': 'block', 'reason': (
        'LAT 啟用檢查未通過：這段對話以 LAT 技能啟動，但這個工作區還沒有本 session 的 LAT 紀錄。'
        f'請依主控恢復程序（{recovery}）執行 activate。'
        '只是閱讀或審查技能時，在回覆中說明原因即可結束。')},
        ensure_ascii=False))


def waiting_questions(record):
    """`(ID, revision, title, asked at)` of this controller's waiting questions with a pending record."""
    panel = panel_module()
    path = panel.controller_questions_path(record['workspace'], record['hcom_name'])
    decisions = Path(record['decisions_path'])
    waiting = []
    for question in panel_module('board').board_questions(path):
        # A submitted answer waits for the controller to record it, not for the user.
        if question['status'] != 'pending':
            continue
        decision = decisions / f'{question["id"]}.md'
        if not decision.is_file():
            continue
        status = read_decision_status(decision)
        if status.error is None and status.status == 'pending':
            waiting.append((question['id'], question['revision'], question['title'],
                            question['asked_at']))
    return waiting


def local_time(value):
    try:
        return datetime.fromisoformat(value).astimezone().strftime('%Y-%m-%d %H:%M')
    except (TypeError, ValueError):
        return '不明'


def start_time(record):
    """Local start time of the record's round, or None when neither source holds a valid one."""
    for value in (record.get('started_at_utc'), ledger_created_at(record)):
        when = local_time(value)
        if when != '不明':
            return when
    return None


def hcom_names():
    """Every name and base name HCOM lists; the LAT_SESSION_HCOM_LIST file stands in for it in tests."""
    fake = os.environ.get('LAT_SESSION_HCOM_LIST')
    try:
        text = Path(fake).read_text() if fake else run_cli(
            ['hcom', 'list', '--json'], timeout=30, failure='hcom list failed')
        value = json.loads(text)
    except (OSError, ValueError) as error:
        raise ValueError(f'HCOM agent list unreadable: {error}') from error
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise ValueError('HCOM agent list unreadable: not a list of agents')
    return {item[key] for item in value for key in ('name', 'base_name')
            if isinstance(item.get(key), str)}


def ledger_created_at(record):
    """The round ledger's created_at, for records written before they carried a start time."""
    try:
        created = read_json(Path(record['ledger_path'])).get('created_at')
    except (KeyError, TypeError, OSError, ValueError):
        return None
    return created if isinstance(created, str) else None


def list_active(args):
    """Print each active controller record; read-only."""
    workspace = workspace_root(args.workspace.resolve(strict=True))
    # Same lookup as session_path: the shared record wins over an older one in the worktree's own .lat.
    found = {}
    for sessions in (workspace / '.lat/sessions', shared_lat_dir(workspace) / 'sessions'):
        for path in sorted(sessions.glob('*.json')) if sessions.is_dir() else ():
            found[path.name] = path
    records = []
    for path in sorted(found.values()):
        try:
            record = read_json(path)
        except (OSError, ValueError):
            continue
        if record.get('status') == 'active':
            records.append((path, record))
    if not records:
        print('沒有現役的主控紀錄')
        return
    names = hcom_names()
    for path, record in records:
        name = record.get('hcom_name')
        if not isinstance(name, str) or not name:
            note = '（舊紀錄沒有 HCOM 名稱，無法核對）'
        elif name in names:
            note = ''
        else:
            note = '（紀錄過期：HCOM 已沒有這個 Agent）'
        when = start_time(record)
        if when is None:
            try:
                when = datetime.fromtimestamp(path.stat().st_mtime).astimezone().strftime('%Y-%m-%d %H:%M')
            except OSError:
                when = '不明'
            else:
                when += '（紀錄最後更新）'
        print(f'{name or "-"} {record.get("client", "?")} {record.get("workspace", "?")} {when}{note}')


def prompt_reminder(record, payload):
    """List the controller's waiting questions when the user sends a new message."""
    prompt = payload.get('prompt')
    if not isinstance(prompt, str) or HCOM_PROMPT.fullmatch(prompt) or legacy_record(record):
        return
    waiting = waiting_questions(record)
    if not waiting:
        return
    lines = [f'LAT 待答提醒：你還有 {len(waiting)} 題待答。']
    lines += [f'- {identifier} r{revision}「{title}」，提問時間 {local_time(asked)}'
              for identifier, revision, title, asked in waiting]
    lines.append('對照使用者這則訊息，判斷各題是否已過時而要撤回（question withdraw），'
                 '或前提改變而要改版；仍適用就繼續等答覆。撤回用法見 '
                 f'{Path(record["skill_dir"]) / "references/question-panel.md"}「撤回過時題目」。')
    context('\n'.join(lines), 'UserPromptSubmit')


GIT_WORD = re.compile(r'(?<![\w./-])git(?![\w.-])')


def branch_drift(record, payload, path):
    """PreToolUse: before a git command, remind the controller once per drift when the main
    checkout is not on the integration branch; another controller may have switched it (#938)."""
    tool_input = payload.get('tool_input')
    command = tool_input.get('command') if isinstance(tool_input, dict) else None
    if not isinstance(command, str) or not GIT_WORD.search(command):
        return
    preauth = preauth_module()
    main = shared_lat_dir(Path(record['workspace'])).parent
    found = preauth.integration_branch(preauth.round_ledger(main, record['session_id']),
                                       preauth.load_layers(main)[0])
    if not found:
        return
    branch, head = found[0], preauth.git(main, 'rev-parse', '--short', 'HEAD')
    if not head:
        return  # Not a Git checkout, or no commit yet.
    current = preauth.git(main, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    marker = path.with_name(f'{path.stem}.branch-drift')
    if current == branch:
        marker.unlink(missing_ok=True)
        return
    now = current or f'a detached HEAD ({head})'
    try:
        if marker.read_text().strip() == now:
            return
    except FileNotFoundError:
        pass
    marker.write_text(now + '\n')
    context(f'LAT branch reminder: the main checkout {main} is on `{now}`, not the integration '
            f'branch `{branch}`. Another controller may have switched it. Find out who before '
            'merging; `preauth do --action merge` refuses to merge on another branch.',
            'PreToolUse')


def warn_reminder(exc):
    print(json.dumps({'systemMessage': f'LAT 待答提醒發生錯誤，未提醒：{exc}'},
                     ensure_ascii=False))


def hook(client):
    # Hook payload IDs are authoritative: the hook process has no client session env.
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return
        event = payload.get('hook_event_name')
        if event == 'Stop':
            message = payload.get('last_assistant_message')
            if not isinstance(message, str):
                return
        elif event == 'SessionStart':
            if payload.get('source') not in ('compact', 'resume'):
                return
        elif event not in ('UserPromptSubmit', 'PreToolUse', 'PostToolUse'):
            return
        sid = session_id(payload.get('session_id'))
        cwd = Path(payload['cwd'])
        if not cwd.is_absolute():
            return
        try:
            root = workspace_root(cwd.resolve(strict=True))
        except ValueError:
            root = None  # A start folder outside Git: only the index can lead to a record.
        path = None if root is None else session_path(root, sid)
        if path is None or not path.exists():
            found = indexed_record(client, sid)
            if found:
                path, root = found
            else:
                if event == 'Stop' and root is not None:
                    activation_check(client, payload, sid)
                return
    except (OSError, ValueError, TypeError, KeyError):
        return
    try:
        record = read_json(path)
        expected = dict(client=client, session_id=sid, role='orchestrator',
                        workspace=hook_workspace(record, root))
        if event != 'Stop':
            expected['status'] = 'active'
        if event == 'UserPromptSubmit':
            if all(record.get(key) == value for key, value in expected.items()):
                try:
                    prompt_reminder(record, payload)
                except Exception as exc:  # noqa: BLE001 - never block the user's message
                    warn_reminder(exc)
            return
        if event == 'PostToolUse':
            if all(record.get(key) == value for key, value in expected.items()) \
                    and wrote_decision_record(record, payload):
                refresh_review_before_command(record)
            return 0
        if event == 'PreToolUse':
            if not all(record.get(key) == value for key, value in expected.items()):
                return 0
            refresh_review_before_command(record)
            if 'close' not in str(payload.get('tool_input')):
                try:
                    branch_drift(record, payload, path)
                except Exception as exc:  # noqa: BLE001 - a reminder never blocks the command
                    print(f'LAT branch reminder skipped: {exc}', file=sys.stderr)
                return 0
            try:
                return close_check(record, payload)
            except Exception as exc:  # noqa: BLE001 - a hook bug only warns
                close_warning(exc)
                return 0
        # Reject known mismatches before checking broken dependencies.
        if any(key in record and record[key] != value for key, value in expected.items()):
            return
        if any(key not in record for key in expected):
            raise ValueError('Incomplete controller identity')
        if event == 'Stop':
            if 'status' not in record:
                raise ValueError('Incomplete controller identity')
            if record.get('status') == 'active' or record.get('status') in ENDED:
                report_stop(record, payload)
            return
        if legacy_record(record):
            dependencies(record, require_watcher=False)
            context(f'{pointer(path, record)}\n'
                    f'Legacy session upgrade: {legacy_upgrade_command(record)}')
            return
        dependencies(record)
        identity = identity_notice(record)
        if ensure_watcher(record, path, rebind=True) is None:
            return
        context(ledger_context(record, identity + pointer(path, record)))
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        if event == 'UserPromptSubmit':
            warn_reminder(exc)
            return
        if event == 'PreToolUse':
            close_warning(exc)
            return 0
        if event == 'PostToolUse':
            print(f'LAT review not updated: {exc}', file=sys.stderr)
            return 0
        if event == 'Stop':
            tag = question_tag(message)
            if tag:
                print(json.dumps({'systemMessage': f'LAT {tag} 檢查發生錯誤，未攔下：{exc}'},
                                 ensure_ascii=False))
            else:
                print(f'LAT report warning: {exc}', file=sys.stderr)
            return
        context(f'LAT recovery error: {path}. Record or recovery files are missing/corrupt. '
                'Stop dependent work and report; do not infer authorization or recreate progress.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    start = sub.add_parser('activate', help='Activate only the current LAT controller')
    start.add_argument('--workspace', type=Path, required=True)
    start.add_argument('--progress', type=Path, required=True)
    start.add_argument('--decisions', type=Path, required=True)
    start.add_argument('--tasks', type=Path, required=True)
    start.add_argument('--hcom-name')
    start.add_argument('--duty-text', help=f'Register the duty too: what it is responsible for, '
                       f'<= {DUTY_LIMIT} shown chars; [text](http url) counts as text')
    start.add_argument('--duty-expected', help='With --duty-text: what the user will see when done')
    stop = sub.add_parser('deactivate', help='End a controller, retaining its record')
    stop.add_argument('--workspace', type=Path, required=True)
    stop.add_argument('--successor', help='HCOM name of the controller taking over, stored as '
                      'the full name')
    # Accepted for older callers; every deactivation ends as 'ended'.
    stop.add_argument('--status', choices=('completed', 'cancelled'), help=argparse.SUPPRESS)
    stop.add_argument('--session-id', help='Explicit ID for manual stale-record deactivation')
    stop.add_argument('--force-unfinished', action='store_true',
                      help='End even though the work ledger check fails; needs --reason')
    stop.add_argument('--skip-retro', action='store_true',
                      help='End without the retro this round needs; needs --reason, kept in the '
                      'session record and the final report')
    stop.add_argument('--reason', help='Why unfinished work is left (kept in the ledger history) '
                      'or why the retro is skipped')
    retro = sub.add_parser('retro-done', help="Record this round's retro, or skip it with a reason")
    retro.add_argument('--workspace', type=Path, required=True)
    retro.add_argument('--by', help='HCOM name of the agent that ran /retro; not this controller')
    retro.add_argument('--summary', help='The /retro-log-legacy summary')
    retro.add_argument('--issue', action='append', help='An issue the retro-log opened; repeatable')
    retro.add_argument('--entry', action='append',
                       help='A feedback entry the retro-log wrote, as "retro #N"; repeatable')
    retro.add_argument('--skip-retro', action='store_true', help='Skip the retro; needs --reason')
    retro.add_argument('--reason', help='Why the retro is skipped')
    duty = sub.add_parser('duty', help="Record this controller's duty for the board")
    duty.add_argument('--workspace', type=Path, required=True)
    duty.add_argument('--text', required=True, help=f'What it is responsible for, <= {DUTY_LIMIT} shown chars; [text](http url) counts as text')
    duty.add_argument('--expected', required=True, help='What the user will see when it is done')
    listing = sub.add_parser('list', help='List controller records and check them against hcom')
    listing.add_argument('--active', action='store_true', required=True,
                         help='List active records; mark those whose agent hcom no longer has')
    listing.add_argument('--workspace', type=Path, required=True)
    sub.add_parser('hook', help='Read SessionStart, Stop, UserPromptSubmit or PreToolUse payload on stdin')
    for action in ('install', 'uninstall'):
        config = sub.add_parser(action, help=f'{action.title()} the independent LAT hook group')
        config.add_argument('--codex-home', type=Path,
                            default=Path(os.environ.get('CODEX_HOME', '~/.codex')))
        config.add_argument('--claude-settings', type=Path,
                            default=Path('~/.claude/settings.json'))
        config.add_argument('--preview', action='store_true', help='Show diff without writing')
    for command in sub.choices.values():
        command.add_argument('--client', choices=tuple(SESSION_ENV), default='codex')
    args = parser.parse_args()
    try:
        if args.action == 'activate':
            activate(args)
        elif args.action == 'deactivate':
            deactivate(args)
        elif args.action == 'duty':
            record_duty(args)
        elif args.action == 'retro-done':
            retro_done(args)
        elif args.action == 'list':
            list_active(args)
        elif args.action == 'hook':
            return hook(args.client) or 0
        else:
            configure(args)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print(f'LAT error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
