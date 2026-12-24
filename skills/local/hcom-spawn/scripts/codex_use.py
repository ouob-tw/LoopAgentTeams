"""The board's two Codex switches (ouob-tw/LoopAgentTeams-work#1073), one file on this host:
$XDG_CONFIG_HOME/lat/codex-use.json (default ~/.config). Read at every use, so a change applies to
the next launch. The board writes it (board/src/lib/server/codex-use.ts); keep the two alike."""
import json
import os
from pathlib import Path


def codex_use():
    """{'worker': bool, 'advisor': bool}: off only when the file plainly says false."""
    base = Path(os.environ.get('XDG_CONFIG_HOME') or '')
    if not base.is_absolute():
        base = Path.home() / '.config'
    try:
        saved = json.loads((base / 'lat/codex-use.json').read_text())
    except (OSError, ValueError, RecursionError):
        saved = None
    if not isinstance(saved, dict):
        saved = {}
    return {key: saved.get(key) is not False for key in ('worker', 'advisor')}
