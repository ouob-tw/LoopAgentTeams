"""Run a Python benchmark operator in a new session with private, durable output."""
import os
from pathlib import Path
import subprocess
import sys

if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: detached.py LOG OPERATOR.py [ARGS...]")
    log = Path(sys.argv[1]).resolve()
    with os.fdopen(os.open(log, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
        child = subprocess.Popen([sys.executable, "-u", *sys.argv[2:]], stdin=subprocess.DEVNULL,
                                 stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
    print(f"pid {child.pid} log {log}")
