"""Run the legacy entry point with its own imports and installation directory."""
import os
from pathlib import Path
import sys


def forward(script):
    path = Path(script).resolve()
    target = path.parents[2] / 'lat-legacy/scripts' / path.name
    os.execv(sys.executable, [sys.executable, str(target), *sys.argv[1:]])
