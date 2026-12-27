#!/usr/bin/env python3
"""Close the agent this runs in: through the LAT board when it can, else its Herdr pane.

Usage: close-self.py

1. Asks the board on its local socket (`{"op": "close"}`). The board works out which agent sent it,
   answers, and closes that agent a few seconds later, so its card leaves the board as well.
2. Outside agy, closes the Herdr pane itself only when the board certainly will not: it is not running, it is
   older than this request (`bad-request`), or it does not serve this kind of agent
   (`"code": "unsupported"`). The board's card may stay then, and the line says so.
   HERDR_PANE_ID gives the pane; Herdr is asked which tab that pane is in now (HERDR_TAB_ID goes
   stale once the pane is moved to another tab, so it is never used). The tab is closed when
   pane_count is 1, otherwise only the pane.
3. Any other refusal, or no clear answer, closes nothing here.

Prints one result line. Exit 0 when the board took it or something was closed, 1 when nothing was
closed or that is not known (the line says why), 2 on a usage error.

The socket is `LAT_BOARD_PROPOSAL_SOCKET`, else `board.sock` in `LAT_BOARD_PROPOSALS_DIR`, else in
`$XDG_STATE_HOME/lat/task-proposals` (`~/.local/state` when not set), as the board works it out.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys

# The board answers within 30 seconds; a little more here.
ANSWER_TIMEOUT_SECONDS = 40
TIMEOUT_SECONDS = 10


class NotClosed(Exception):
    """Nothing is to be closed here; the message is the line to print."""


def absolute(name, default):
    value = os.environ.get(name, '')
    return Path(value) if os.path.isabs(value) else default


def socket_path():
    state = absolute('XDG_STATE_HOME', Path.home() / '.local/state')
    return absolute('LAT_BOARD_PROPOSAL_SOCKET',
                    absolute('LAT_BOARD_PROPOSALS_DIR', state / 'lat/task-proposals') / 'board.sock')


def ask_board():
    """None once the board has taken the close; why the board certainly will not do it, when Herdr
    is to do it instead; NotClosed otherwise."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(ANSWER_TIMEOUT_SECONDS)
        try:
            connection.connect(str(socket_path()))
        except (FileNotFoundError, ConnectionRefusedError, NotADirectoryError):
            return '看板沒在執行'
        except OSError as error:
            raise NotClosed(f'沒有關閉：連不上看板（{error}）')
        answer = b''
        try:
            connection.sendall(b'{"op": "close"}\n')
            while b'\n' not in answer:
                chunk = connection.recv(65536)
                if not chunk:
                    break
                answer += chunk
        except OSError:
            pass
    try:
        reply = json.loads(answer.split(b'\n', 1)[0].decode())
    except ValueError:
        reply = None
    if isinstance(reply, dict) and reply.get('ok') is True:
        return None
    error = reply.get('error') if isinstance(reply, dict) and reply.get('ok') is False else None
    if not error or error in ('board-timeout', 'failed'):
        raise NotClosed('結果不明：看板沒有明確回應，不確定會不會關閉；這裡沒有關閉任何窗格')
    if error == 'bad-request':
        return '看板是舊版，還不能關閉 Agent'
    if error == 'refused' and reply.get('code') == 'unsupported':
        return '看板不支援關閉這種 Agent'
    raise NotClosed(f'沒有關閉，看板拒絕：{reply.get("reason") or error}')


def run_herdr(*args):
    """Run a herdr command and return its stdout, or raise RuntimeError with the reason."""
    try:
        done = subprocess.run(['herdr', *args], text=True, capture_output=True, timeout=TIMEOUT_SECONDS)
    except FileNotFoundError:
        raise RuntimeError('找不到 herdr 指令')
    except subprocess.TimeoutExpired:
        raise RuntimeError(f'herdr {" ".join(args)} 逾時沒有回應')
    if done.returncode != 0:
        detail = (done.stdout.strip() or done.stderr.strip()).splitlines()
        raise RuntimeError(f'herdr {" ".join(args)} 失敗：{detail[0] if detail else f"結束碼 {done.returncode}"}')
    return done.stdout


def herdr(*args):
    """Return the parsed `result` of a herdr query, or raise RuntimeError with the reason."""
    try:
        body = json.loads(run_herdr(*args))
        result = body['result']
    except (ValueError, KeyError, TypeError):
        raise RuntimeError(f'herdr {" ".join(args)} 的回應不是預期的 JSON')
    if not isinstance(result, dict):
        raise RuntimeError(f'herdr {" ".join(args)} 的回應不是預期的 JSON')
    return result


def current_tab(pane_id):
    pane = herdr('pane', 'get', pane_id).get('pane')
    tab_id = pane.get('tab_id') if isinstance(pane, dict) else None
    if not tab_id or not isinstance(tab_id, str):
        raise RuntimeError(f'查不到窗格 {pane_id} 目前所在的分頁')
    return tab_id


def pane_count(tab_id):
    tab = herdr('tab', 'get', tab_id).get('tab')
    count = tab.get('pane_count') if isinstance(tab, dict) else None
    if not isinstance(count, int) or isinstance(count, bool) or count < 1:
        raise RuntimeError(f'查不到分頁 {tab_id} 的窗格數')
    return count


def close_in_herdr(note):
    pane_id = os.environ.get('HERDR_PANE_ID', '')
    if not pane_id:
        print('沒有 HERDR_PANE_ID，不關閉，請自行結束本對話')
        return 1
    try:
        tab_id = current_tab(pane_id)
        count = pane_count(tab_id)
        if count == 1:
            run_herdr('tab', 'close', tab_id)
            print(f'已關閉分頁 {tab_id}（只有自己一個窗格）{note}')
        else:
            run_herdr('pane', 'close', pane_id)
            print(f'已關閉窗格 {pane_id}（分頁 {tab_id} 還有其他 {count - 1} 個窗格）{note}')
    except RuntimeError as error:
        print(f'沒有關閉：{error}')
        return 1
    return 0


def agy_caller():
    """Only the board can safely verify and close an agy caller."""
    if os.environ.get('HCOM_TOOL') == 'antigravity':
        return True
    pid = os.getppid()
    while pid > 1:
        try:
            head, tail = Path(f'/proc/{pid}/stat').read_text().rsplit(') ', 1)
            if head.split(' (', 1)[1] == 'agy':
                return True
            pid = int(tail.split()[1])
        except (OSError, ValueError, IndexError):
            return True
    return False


def main(argv):
    if len(argv) != 1:
        print('用法：close-self.py', file=sys.stderr)
        return 2
    try:
        fallback = ask_board()
    except NotClosed as error:
        print(error)
        return 1
    if fallback is None:
        print('看板已收下，幾秒後會關閉這個 Agent；請現在結束這一回合')
        return 0
    if agy_caller():
        print(f'沒有關閉：{fallback}。請在支援 agy 的看板關閉，或到 Herdr 結束自己的對話。')
        return 1
    return close_in_herdr(f'；{fallback}，看板上的卡片可能還在')


if __name__ == '__main__':
    sys.exit(main(sys.argv))
