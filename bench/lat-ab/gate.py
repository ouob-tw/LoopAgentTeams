"""Serialize heavy commands without changing the gate's public path in retries."""
import fcntl
from pathlib import Path
import sys

# Registered runs launch this same entry point once per suite. Lock only the children.
registered = sys.argv[1:2] == ["run"] and "--registered" in sys.argv[2:] and "--" not in sys.argv[2:]
if not registered and sys.argv[1:2] in (["run"], ["affected"], ["light"], ["background"]):
    admission = open("/run/suite.lock", "rb")
    fcntl.flock(admission, fcntl.LOCK_EX)
core = Path(__file__).with_name("suite-gate-core.py")
exec(compile(core.read_bytes(), __file__, "exec"))
