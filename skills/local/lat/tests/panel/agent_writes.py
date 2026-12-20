"""An agent's write to a questions file while the panel has it open."""
import json
from pathlib import Path
import re
import sys

LAT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(LAT / "herdr-panel"), str(LAT / "scripts")]
import questions


def write_question(path, question_id, text):
    """Add a question, or replace it as the next revision with an empty answer."""
    title, _, body = text.partition("\n")
    path = Path(path)
    with questions._path_lock(path):
        document = path.read_text(encoding="utf-8") if path.exists() else ""
        old = next((item for item in questions._sections(document) if item["id"] == question_id), None)
        revision = old["revision"] + 1 if old else 1
        section = (f"{title}\n{question_id} · r{revision} · 待答\n\n{body.strip(chr(10))}\n\n"
                   "答覆：\n\n- [ ] 送出\n")
        start, end = (old["start"], old["end"]) if old else (len(document), len(document))
        head = document[:start]
        if head and not old:
            head = re.sub(r"\n*\Z", "\n\n", head)
        questions._replace_locked(path, head + section + ("\n" if document[end:] else "") + document[end:])
    return revision


def mark_recorded(path, question_id, now=None):
    """Mark the current revision of a submitted question recorded."""
    path = Path(path)
    [item] = [q for q in questions._sections(path.read_text(encoding="utf-8")) if q["id"] == question_id]
    with questions._path_lock(path):
        questions._set_recorded_locked(path, question_id, item["revision"],
                                       questions._section_sha256(item), now=now)


def write_session(state_home, workspace, session_id, agent, client="claude"):
    """The record session activate leaves for a controller."""
    path = Path(state_home) / "lat2/sessions" / f"{client}-{session_id}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    workspace = Path(workspace).resolve()
    path.write_text(json.dumps(dict(
        version=2, client=client, session_id=session_id, status="active", workspace=str(workspace),
        agent=agent, round=1, ledger=str(workspace / f".lat/v2/ledgers/{session_id}-r1.json"))))
