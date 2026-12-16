"""Preserve the pre-switch maintenance command for scheduled host checks."""
import os
from pathlib import Path
import sys

target = Path(__file__).resolve().parents[2] / 'hcom-spawn-legacy/scripts/empty-panes.py'
os.execv(sys.executable, [sys.executable, str(target), *sys.argv[1:]])
