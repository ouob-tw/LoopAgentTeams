"""Serialize heavy commands without changing the gate's public path in retries."""
import fcntl
from pathlib import Path
import sys

if sys.argv[1:2] in (["run"], ["affected"], ["light"], ["background"]):
    admission = open("/run/suite.lock", "rb")
    fcntl.flock(admission, fcntl.LOCK_EX)
core = Path(__file__).with_name("suite-gate-core.py")
exec(compile(core.read_bytes(), __file__, "exec"))
