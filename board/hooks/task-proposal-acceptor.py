#!/usr/bin/env python3
"""Accept task proposals on the board's local socket and verify who sent them, the way pd does.

The board starts this program and watches it (src/lib/server/task-proposals.ts); it never runs on
its own. Usage: `task-proposal-acceptor.py <socket path>`; the hcom command to list agents with is
the JSON array in `LAT_PROPOSAL_HCOM_COMMAND` (`["hcom"]` when not set), and the LAT skill folder
whose `scripts/_lat_common.py` gives LAT's own rules for its session records is
`LAT_PROPOSAL_LAT_DIR` (the board's `latDir`).

Each connection to the socket sends one JSON line, `{"op": "submit", "proposal": {...}}`,
`{"op": "withdraw", "id": "..."}`, `{"op": "away", "task": "..."}` (a controller's
為事件任務暫停並關閉自己) or `{"op": "close"}` (any agent closing itself; it names no target: the
board closes the verified sender), and gets one JSON line back. Before anything reaches the board
the sender is verified, starting from SO_PEERCRED of this accepted connection, never from a PID or
name the sender gives:

1. the peer's account must be this program's (the board's) account;
2. walking up the parents from the peer finds the originating client; agy requires a single client;
   each step is a snapshot of /proc/<pid>/stat and status (PID, parent, start time, name);
3. its environment gives the HCOM name, client and process ID (`HCOM_INSTANCE_NAME`, `HCOM_TOOL`,
   `HCOM_PROCESS_ID`, which may be missing or left over); the client must be the process's own name;
4. `hcom list --json` must hold exactly one agent with that process ID, of that client, whose name
   or base name is the environment's name; its name is the verified HCOM name. When no listed agent
   has that process ID (an identity taken back with `hcom start --as` is listed with an empty
   `launch_context`), exactly one agent of that name and client with no process ID in its
   `launch_context` must have the agent's conversation ID as its `session_id`. The conversation ID
   (`SESSION_ENV` of the client) is the one the agent handed down: Claude and Codex set it only in
   their children's environment, so it is read from the processes below the agent on the walk, the
   nearest one to the agent that has the variable counting (an inline `VAR=x command` further down
   does not change it; an `exec` in the agent's own shell does, like any forged environment of the
   same account), and from the agent's own environment only when none has it. A name alone never
   matches, and a listed agent whose process ID is a different one is never matched by its
   conversation ID. Such a sender's process ID is `session:<conversation ID>`, so only the same
   conversation can withdraw what it sent. Agy instead requires the HCOM incarnation, process
   ownership, native presence file, registered conversation and physical working folder to agree;
5. the role is read from LAT's session records (never a reason to refuse here): an active record
   of the agent's session with its HCOM name is `controller` (LAT 主控), no such record `agent`
   (一般 Agent), a record, folder or LAT install that cannot be read `unknown` (無法判斷);
6. every snapshot of the walk is taken again, last, right before the request is handed on: a
   process that ended or was replaced meanwhile refuses. The peer's own snapshot is taken as soon
   as the connection is accepted, before its request is read, and the walk must start from it.

Any step that fails answers `{"ok": false, "error": "refused", "reason": ...}` and nothing reaches
the board. `"code": "unsupported"` is added when the board cannot serve this kind of sender at all: no
Claude or Codex above it, or one hcom did not start.

`close` is refused as well when the sender may be another agent than the verified one, whose HCOM
identity it was started with: see `own_request`.

Verified requests go to the board on standard output, one JSON line each with a sequence number
(`{"seq": 1, "op": ..., "proposer": {...}, ...}`); the board answers on standard input
(`{"seq": 1, "reply": {...}}`) and the reply goes back to the sender as is; a board that does not
answer in 30 seconds gets the sender `{"ok": false, "error": "board-timeout", ...}`. Lines with `event`
(`ready`, `refused`, and `lat-rules-unavailable`, after which every role is `unknown`) are for the
board's log only. Standard
input closing (the board ended) ends this program and removes the socket. The socket is bound
under umask 0177, so it is 0600 from the start; by default it is in the task-proposal folder (0700).

This verifies the process that sent the request; it is not tamper-proof against another process of
the same account, as pd's own note says.

Only the standard library.
"""
import importlib.util
import json
import os
import re
from pathlib import Path
import socket
import stat
import struct
import subprocess
import sys
import threading

AGENT_NAMES = ('claude', 'codex', 'agy')
AGY_LOCK = re.compile(r'([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.lock')
AGY_TRANSCRIPT = re.compile(r'(?:^|/)brain/([A-Za-z0-9][A-Za-z0-9_-]{0,127})/')
MAX_REQUEST_BYTES = 1024 * 1024
HCOM_TIMEOUT_SECONDS = 5
GIT_TIMEOUT_SECONDS = 5
# How long one sender may take to send its request, and the board to answer it.
REQUEST_TIMEOUT_SECONDS = 10
BOARD_TIMEOUT_SECONDS = 30
SESSION_ENV = dict(claude='CLAUDE_CODE_SESSION_ID', codex='CODEX_THREAD_ID')
ENDED = ('ended', 'completed', 'cancelled')


class Refused(Exception):
    """The sender could not be verified; the message is told to it, with a code when it has one."""

    def __init__(self, reason, code=None):
        super().__init__(reason)
        self.code = code

    def reply(self):
        return dict(ok=False, error='refused', reason=str(self), **(dict(code=self.code) if self.code else {}))


def snapshot(pid):
    """(pid, parent, start time, name) of a live process, read twice over /proc so it agrees with itself."""
    try:
        raw = (Path('/proc') / str(pid) / 'stat').read_bytes().decode()
        status_text = (Path('/proc') / str(pid) / 'status').read_bytes().decode()
    except OSError:
        raise Refused('送出的程序在查證途中結束或被替換')
    try:
        head, sep, tail = raw.rpartition(') ')
        fields = tail.split()
        stat_pid, comm = head.split(' (', 1)
        status = dict(line.split(':', 1) for line in status_text.splitlines() if ':' in line)
        consistent = (sep and int(stat_pid) == pid and int(status['Pid']) == pid
                      and int(status['PPid']) == int(fields[1]) and status['Name'].strip() == comm
                      and fields[0] not in ('Z', 'X', 'x'))
        taken = pid, int(fields[1]), int(fields[19]), comm
    except (ValueError, KeyError, IndexError):
        consistent = False
    if not consistent:
        raise Refused('送出的程序在查證途中結束或被替換')
    return taken


def recheck(chain):
    for taken in reversed(chain):
        try:
            again = snapshot(taken[0])
        except Refused:
            again = None
        if again != taken:
            raise Refused('送出的程序在查證途中結束或被替換')


def agent_ancestor(pid):
    chain = []
    clients = []
    seen = set()
    while pid > 1 and pid not in seen and len(chain) < 256:
        seen.add(pid)
        taken = snapshot(pid)
        chain.append(taken)
        if taken[3] in AGENT_NAMES:
            clients.append((taken, len(chain)))
        pid = taken[1]
    if any(taken[3] == 'agy' for taken, _ in clients):
        if len(clients) != 1 or pid > 1:
            raise Refused('送出指令的 agy 在另一個 Agent 裡，無法確認是自己的請求')
    if clients:
        taken, end = clients[0]
        return taken, chain[:end]
    raise Refused('找不到送出它的 Claude 或 Codex 程序：請在 Agent 裡執行這個指令', 'unsupported')


def environment(pid):
    try:
        raw = (Path('/proc') / str(pid) / 'environ').read_bytes()
    except OSError:
        raise Refused('讀不到送出它的 Agent 的環境變數')
    return {key.decode(errors='replace'): value.decode(errors='replace')
            for key, value in (part.split(b'=', 1) for part in raw.split(b'\0') if b'=' in part)}


def label(value):
    return (isinstance(value, str) and 0 < len(value) <= 128
            and not any(ord(c) < 32 or ord(c) == 127 for c in value))


def hcom_command():
    given = os.environ.get('LAT_PROPOSAL_HCOM_COMMAND')
    if not given:
        return ['hcom']
    command = json.loads(given)
    if not isinstance(command, list) or not command or not all(isinstance(p, str) for p in command):
        raise SystemExit('LAT_PROPOSAL_HCOM_COMMAND must be a JSON array of strings')
    return command


def hcom_records(command):
    try:
        result = subprocess.run([*command, 'list', '--json'], stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=HCOM_TIMEOUT_SECONDS)
        records = json.loads(result.stdout) if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        records = None
    if not isinstance(records, list):
        raise Refused('讀不到 hcom 的名單，無法查證 HCOM 名稱')
    return [record for record in records if isinstance(record, dict)]


def listed_process_id(record):
    context = record.get('launch_context')
    return context.get('process_id') if isinstance(context, dict) else None


def handed_down_session(chain, client):
    """The agent's conversation ID as the agent handed it down: from the processes below the agent
    on the walk, the nearest one to the agent that has the variable counting, so a process further
    down cannot replace it; from the agent's own environment only when none below has it. '' when
    none has it, when the counting one's is empty or not a plain label, or when an environment on
    the way cannot be read."""
    for taken in [*reversed(chain[:-1]), chain[-1]]:
        try:
            value = environment(taken[0]).get(SESSION_ENV[client])
        except Refused:
            return ''
        if value is not None:
            return value if label(value) else ''
    return ''


def named(record, env_name):
    return label(record.get('name')) and env_name in (record.get('name'), record.get('base_name'))


def hcom_record(command, env_name, client, process_id, session_id):
    """The listed agent the sender is: by HCOM process ID, else (an identity taken back with
    `hcom start --as`, whose `launch_context` hcom lists empty) by conversation ID."""
    records = hcom_records(command)
    matches = [record for record in records if listed_process_id(record) == process_id] if process_id else []
    if len(matches) == 1:
        record = matches[0]
        if not named(record, env_name):
            raise Refused(f'HCOM 名稱對不上：{env_name} 和 hcom 名單裡的名稱不同')
        if record.get('tool') not in (None, client):
            raise Refused(f'HCOM 名稱對不上：hcom 名單裡的 {record["name"]} 不是 {client}')
        return record
    if matches:
        raise Refused(f'HCOM 名稱對不上：hcom 的名單裡有不只一個 {env_name} 的程序')
    same_name = [record for record in records if record.get('tool') == client and named(record, env_name)]
    reclaimed = [record for record in same_name if not listed_process_id(record)
                 and label(session_id) and record.get('session_id') == session_id]
    if len(reclaimed) == 1:
        return reclaimed[0]
    base_name = same_name[0].get('base_name') if len(same_name) == 1 else None
    reopen = base_name if label(base_name) else env_name  # `hcom r` takes the base name
    raise Refused(f'HCOM 名稱對不上：hcom 的名單裡沒有 {env_name} 這個程序，對話編號也對不上。'
                  f'請關掉這個對話後用 `hcom r {reopen}` 重新開啟')


def agy_record(agent, command, name, process_id, folder):
    """Bind HCOM's Linux process incarnation to the conversation the real process holds."""
    pid, _, ticks, _ = agent
    proc = Path('/proc') / str(pid)
    try:
        uid = re.search(r'^Uid:\s+(\d+)\s+(\d+)', (proc / 'status').read_text(), re.M)
        argv = (proc / 'cmdline').read_bytes().split(b'\0')[:2]
        boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        if (not uid or any(int(value) != os.getuid() for value in uid.groups())
                or not any(os.path.basename(arg) == b'agy' for arg in argv) or not boot):
            raise Refused('無法確認 agy 的程序來源或系統帳號')
        sessions = set()
        for descriptor in (proc / 'fd').iterdir():
            try:
                target = descriptor.readlink()
            except FileNotFoundError:
                continue
            if target.parent.name == 'presence':
                match = AGY_LOCK.fullmatch(target.name)
                if not match:
                    raise Refused('agy 的對話檔案格式無法辨識')
                sessions.add(match[1])
        if len(sessions) != 1:
            raise Refused('無法確認 agy 正在執行哪段對話')
    except OSError:
        raise Refused('讀不到 agy 的程序或對話資料')
    session, = sessions
    records = hcom_records(command)
    matches = [record for record in records if named(record, name) or listed_process_id(record) == process_id]
    if len(matches) != 1:
        raise Refused('HCOM 名單找不到唯一的 agy 登記')
    record, = matches
    context = record.get('launch_context')
    if (not named(record, name) or record.get('tool') != 'antigravity'
            or record.get('status') not in ('active', 'listening', 'blocked')
            or record.get('process_bound') is not True or not isinstance(context, dict)
            or listed_process_id(record) != process_id or context.get('pid_identity') != f'linux:{boot}:{ticks}'):
        raise Refused('HCOM 登記和 agy 的程序或啟動時間不符')
    transcript = record.get('transcript_path')
    transcript_id = AGY_TRANSCRIPT.search(transcript) if isinstance(transcript, str) else None
    registered = record.get('session_id')
    if ((registered or (transcript_id and transcript_id[1])) != session
            or (transcript_id and transcript_id[1] != session)):
        raise Refused('HCOM 登記與 agy 的對話編號不符')
    directory = record.get('directory')
    if not isinstance(directory, str) or not os.path.isabs(directory) or os.path.realpath(directory) != folder:
        raise Refused('HCOM 登記與 agy 的工作資料夾不符')
    return record, session


def own_request(chain, env, record, handed_down):
    """Raise Refused unless the request is the verified agent's own. A client started inside an
    agent has that agent's HCOM identity in its environment, but another conversation, or another
    HCOM identity set below it: closing "itself" would close the agent it was started in. An Agy started
    there without hcom has no identity of its own to tell it by, only its process on the way up."""
    if any(taken[3] == 'agy' for taken in chain):
        raise Refused(f'送出的是在 {record["name"]} 裡啟動的 Agy，不是 {record["name"]} 自己')
    session_id = record.get('session_id')
    if not label(session_id):
        raise Refused(f'hcom 的名單裡沒有 {record["name"]} 的對話編號，無法確認要關閉的是你自己')
    if handed_down and handed_down != session_id:
        raise Refused(f'送出的是另一段對話，不是 {record["name"]} 自己')
    sender = environment(chain[0][0])
    # One that is missing says nothing: a client may keep it from the commands it runs.
    if any(sender.get(key) and sender[key] != env.get(key) for key in ('HCOM_INSTANCE_NAME', 'HCOM_PROCESS_ID')):
        raise Refused(f'送出的是另一個 Agent，不是 {record["name"]} 自己')


def verify(peer, command, lat, own=False):
    """The verified proposer of a connection whose peer was `peer` (its snapshot when the connection
    was accepted); raises Refused. With `own`, only for a request of the agent itself (`own_request`)."""
    agent, chain = agent_ancestor(peer[0])
    if chain[0] != peer:
        raise Refused('送出的程序在查證途中結束或被替換')
    recheck(chain)
    env = environment(agent[0])
    env_name, client, process_id = (env.get(key, '') for key in
                                    ('HCOM_INSTANCE_NAME', 'HCOM_TOOL', 'HCOM_PROCESS_ID'))
    if not label(env_name):
        raise Refused('這個 Agent 沒有 HCOM 名稱：請在 hcom 啟動的 Agent 裡執行',
                      None if agent[3] == 'agy' else 'unsupported')
    expected = 'antigravity' if agent[3] == 'agy' else agent[3]
    if client != expected:
        raise Refused(f'HCOM 記錄的 client（{client or "沒有"}）和送出的程序（{agent[3]}）不符')
    process_id = process_id if label(process_id) else ''
    try:
        folder = os.readlink(f'/proc/{agent[0]}/cwd')
    except OSError:
        raise Refused('送出的程序在查證途中結束或被替換')
    if client == 'antigravity':
        if not process_id:
            raise Refused('agy 缺少 HCOM 的啟動紀錄')
        record, session_id = agy_record(agent, command, env_name, process_id, folder)
        proposer = dict(name=record['name'], client='agy', pid=agent[0], startTime=agent[2],
                        processId=process_id, sessionId=session_id, folder=folder)
        proposer['role'] = role(proposer, lat)
        recheck(chain)
        return proposer
    handed_down = handed_down_session(chain, client)
    record = hcom_record(command, env_name, client, process_id, handed_down)
    if own:
        own_request(chain, env, record, handed_down)
    if not (process_id and listed_process_id(record) == process_id):
        # Verified by its conversation ID: that, not a left-over process ID, is whom it withdraws as.
        process_id = f'session:{record["session_id"]}'
    session_id = record.get('session_id') if label(record.get('session_id')) else env.get(SESSION_ENV[client], '')
    proposer = dict(name=record['name'], client=client, pid=agent[0], startTime=agent[2],
                    processId=process_id, sessionId=session_id or None, folder=folder)
    proposer['role'] = role(proposer, lat)
    recheck(chain)
    return proposer


def lat_rules():
    """LAT's own `_lat_common` (where a folder's session records are, which stored name is the
    controller's), from the board's LAT skill folder; None when it cannot be loaded."""
    folder = os.environ.get('LAT_PROPOSAL_LAT_DIR', '')
    path = Path(folder) / 'scripts/_lat_common.py'
    try:
        spec = importlib.util.spec_from_file_location('_lat_common', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module if callable(getattr(module, 'shared_lat_dir', None)) and callable(getattr(module, 'same_controller', None)) else None
    except Exception:  # noqa: BLE001 - no LAT install leaves every role unknown
        return None


def checkout_top(folder):
    """The top of the git checkout or worktree `folder` is in, as LAT's records name workspaces;
    the folder itself outside git."""
    try:
        result = subprocess.run(['git', '-C', folder, 'rev-parse', '--show-toplevel'], stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=GIT_TIMEOUT_SECONDS)
    except (OSError, subprocess.TimeoutExpired):
        return folder
    top = result.stdout.strip()
    return top if result.returncode == 0 and top else folder


def role(proposer, lat):
    """`controller`, `agent` or `unknown` from LAT's session record of the proposer's session."""
    session_id = proposer.get('sessionId')
    if not session_id:
        return 'agent'
    if lat is None or '/' in session_id or session_id in ('.', '..'):
        return 'unknown'
    top = checkout_top(proposer['folder'])
    try:
        shared = Path(lat.shared_lat_dir(top))
    except Exception:  # noqa: BLE001 - git failing in an unexpected way
        return 'unknown'
    # LAT keys sessions by client and conversation across all workspaces.
    state = os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'
    client = proposer['client']
    path = Path(state) / 'lat2/sessions' / f'{client}-{session_id}.json'
    try:
        record = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return 'agent'
    except (OSError, ValueError):
        return 'unknown'
    if not isinstance(record, dict) or record.get('status') not in ('active', 'inactive'):
        return 'unknown'
    if (record['status'] == 'active' and record.get('version') == 2 and record.get('client') == client
            and record.get('session_id') == session_id
            and record.get('workspace') in (proposer['folder'], top, str(shared.parent))
            and label(record.get('agent')) and lat.same_controller(record['agent'], proposer['name'])):
        return 'controller'
    return 'agent'


class Board:
    """The pipe to the board: requests out on standard output, replies in on standard input."""

    def __init__(self):
        self.lock = threading.Lock()
        self.waiting = {}
        self.seq = 0
        self.closed = threading.Event()

    def emit(self, value):
        line = json.dumps(value, ensure_ascii=False) + '\n'
        with self.lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    def forward(self, value):
        """Hand a verified request to the board and wait for its reply."""
        done = threading.Event()
        box = {}
        with self.lock:
            self.seq += 1
            seq = self.seq
            self.waiting[seq] = (done, box)
        self.emit(dict(value, seq=seq))
        if not done.wait(BOARD_TIMEOUT_SECONDS):
            with self.lock:
                self.waiting.pop(seq, None)
            return dict(ok=False, error='board-timeout', reason='看板沒有回應')
        return box['reply']

    def read_replies(self):
        for line in sys.stdin:
            try:
                value = json.loads(line)
                seq, reply = value['seq'], value['reply']
            except (ValueError, KeyError, TypeError):
                continue
            with self.lock:
                entry = self.waiting.pop(seq, None)
            if entry:
                entry[1]['reply'] = reply
                entry[0].set()
        self.closed.set()


def peer_of(connection):
    creds = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
    pid, uid, _gid = struct.unpack('3i', creds)
    return pid, uid


def read_request(connection):
    connection.settimeout(REQUEST_TIMEOUT_SECONDS)
    data = b''
    while b'\n' not in data:
        chunk = connection.recv(65536)
        if not chunk:
            break
        data += chunk
        if len(data) > MAX_REQUEST_BYTES:
            return None
    try:
        value = json.loads(data.split(b'\n', 1)[0].decode())
    except (ValueError, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def reply_to_sender(connection, value):
    try:
        connection.sendall((json.dumps(value, ensure_ascii=False) + '\n').encode())
    except OSError:
        pass


def handle(connection, board, command, lat):
    """Take the sender's snapshot at once, read its request, verify it, and hand it straight on."""
    op = None
    try:
        pid, uid = peer_of(connection)
        if uid != os.getuid():
            board.emit(dict(event='refused', reason='other account', peer_pid=pid))
            return reply_to_sender(connection, dict(ok=False, error='refused', reason='送出的程序不是看板的系統帳號'))
        try:
            peer = snapshot(pid)
        except Refused as refused:
            board.emit(dict(event='refused', reason=str(refused), peer_pid=pid))
            return reply_to_sender(connection, refused.reply())
        request = read_request(connection)
        op = request.get('op') if request else None
        if op not in ('submit', 'withdraw', 'away', 'close'):
            return reply_to_sender(connection, dict(ok=False, error='bad-request', reason='看不懂這個請求'))
        try:
            proposer = verify(peer, command, lat, own=op == 'close')
        except Refused as refused:
            board.emit(dict(event='refused', reason=str(refused), peer_pid=pid))
            return reply_to_sender(connection, refused.reply())
        if op == 'submit':
            forwarded = dict(op='submit', proposer=proposer, proposal=request.get('proposal'))
        elif op == 'away':
            forwarded = dict(op='away', proposer=proposer, task=request.get('task'))
        elif op == 'close':
            forwarded = dict(op='close', proposer=proposer)
        else:
            forwarded = dict(op='withdraw', proposer=proposer, id=request.get('id'))
        reply_to_sender(connection, board.forward(forwarded))
    except (OSError, ValueError) as error:
        # To close-self.py `bad-request` means a board that does not know `close`, which this one does.
        code = 'failed' if op == 'close' else 'bad-request'
        reply_to_sender(connection, dict(ok=False, error=code, reason=f'這個請求沒能處理：{error}'))
    finally:
        connection.close()


def listen(path):
    # A folder made here is the board's own (0700); one that is there already is left as it is.
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.exists() or path.is_symlink():
        if not stat.S_ISSOCK(path.lstat().st_mode):
            raise SystemExit(f'{path} is not a socket; refusing to replace it')
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            probe.connect(str(path))
            raise SystemExit(f'another acceptor already listens on {path}')
        except (ConnectionRefusedError, FileNotFoundError):
            path.unlink(missing_ok=True)
        finally:
            probe.close()
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    try:
        server.bind(str(path))
    finally:
        os.umask(old)
    os.chmod(path, 0o600)
    server.listen(16)
    return server


def main():
    if len(sys.argv) != 2:
        raise SystemExit('usage: task-proposal-acceptor.py <socket path>')
    path = Path(sys.argv[1])
    command = hcom_command()
    lat = lat_rules()
    server = listen(path)
    board = Board()
    threading.Thread(target=board.read_replies, daemon=True).start()
    identity = path.stat().st_ino

    def accept():
        while True:
            try:
                connection, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=handle, args=(connection, board, command, lat), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    board.emit(dict(event='ready', pid=os.getpid()))
    if lat is None:
        board.emit(dict(event='lat-rules-unavailable', lat_dir=os.environ.get('LAT_PROPOSAL_LAT_DIR', '')))
    board.closed.wait()
    server.close()
    try:
        if path.stat().st_ino == identity:
            path.unlink()
    except OSError:
        pass


if __name__ == '__main__':
    main()
