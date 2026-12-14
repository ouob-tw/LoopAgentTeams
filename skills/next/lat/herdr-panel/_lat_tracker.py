"""Board dependencies retained from the original _lat_tracker.py."""
from pathlib import Path
import re
TRACKER_DOC = Path('docs/agents/issue-tracker.md')
REPO_FLAG = re.compile(r'-R\s+`?([\w.-]+/[\w.-]+)`?')


def tracker_repo(workspace):
    """The `owner/repo` the project's tracker doc tells `gh` to use, or None (not a GitHub tracker)."""
    try:
        text = (Path(workspace) / TRACKER_DOC).read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None
    found = REPO_FLAG.search(text)
    return found.group(1) if found else None
