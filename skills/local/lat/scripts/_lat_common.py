"""Keep the board proposal acceptor's legacy record lookup at its installed path."""
from pathlib import Path
import runpy

_rules = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lat-legacy/scripts/_lat_common.py'))
shared_lat_dir = _rules['shared_lat_dir']
same_controller = _rules['same_controller']
