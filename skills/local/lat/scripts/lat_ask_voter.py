"""Run one advisor's program and leave none of its processes behind.

`codex` is a wrapper, and Codex starts tool servers in process groups of their own, so ending the
wrapper or its group is not enough. This process adopts whatever loses its parent below it and ends
its own children until none is left: when the program ends, when its time is up, and when the vote
itself is gone, however that ended. Only its own children are ever signalled.
"""
import ctypes
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time

TIMED_OUT, NOT_FOUND = 124, 127
PR_SET_CHILD_SUBREAPER = 36


def guarded(command, seconds, lifeline):
    """The command line for `command`; `lifeline` is a pipe's read end, closed by the vote's end."""
    return [sys.executable, __file__, str(seconds), str(lifeline), *command]


def ended(pid):
    # The program stays unreaped, so its number still names its group in end_all.
    return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None


def end_all(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    children = Path('/proc/thread-self/children')
    give_up = time.monotonic() + 5
    # A child that dies hands its own children to this process, so each pass goes one level deeper.
    while time.monotonic() < give_up:
        try:
            for child in children.read_text().split():
                os.kill(int(child), signal.SIGKILL)
        except OSError:
            pass  # No such list outside Linux; the group is all that can be ended there.
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        time.sleep(0.01)


def main(seconds, lifeline, *command):
    end, lifeline = time.monotonic() + float(seconds), int(lifeline)
    # Only noted, so that it cannot interrupt the start of the program or end_all.
    stop = []
    signal.signal(signal.SIGTERM, lambda *_: stop.append(True))
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)  # Ignored by a caller, it would leave no exit code to read.
    if sys.platform == 'linux':
        ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    if select.select([lifeline], [], [], 0)[0]:
        return TIMED_OUT
    # Keep the controller's reaper markers on this guard. Only the client must be
    # anonymous to HCOM; keep its database location and the client's own settings.
    env = {name: value for name, value in os.environ.items()
           if not name.startswith('HCOM_') or name == 'HCOM_DIR'}
    try:
        program = subprocess.Popen(command, start_new_session=True, env=env)
    except OSError:
        return NOT_FOUND
    try:
        while not ended(program.pid):
            if stop or time.monotonic() >= end or select.select([lifeline], [], [], 0.05)[0]:
                return TIMED_OUT
        code = os.waitid(os.P_PID, program.pid, os.WEXITED | os.WNOWAIT)
        return code.si_status if code.si_code == os.CLD_EXITED else 128 + code.si_status
    finally:
        end_all(program.pid)


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
