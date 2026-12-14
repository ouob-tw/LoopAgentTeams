"""Keep the gate cache private, share only admission to expensive runs."""
import fcntl
from pathlib import Path
import runpy
import sys

if sys.argv[1:2] in (["run"], ["affected"], ["light"]):
    lock = open("/run/suite.lock", "rb")
    fcntl.flock(lock, fcntl.LOCK_EX)
runpy.run_path(str(Path(__file__).with_name("suite-gate-core.py")), run_name="__main__")
