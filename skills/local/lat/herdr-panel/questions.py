"""Question files, guarded answers, journals and report retention."""


from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import textwrap
import time
from typing import NamedTuple
from urllib.parse import urlsplit

from lat_ask import locked as _path_lock
from lat_preauth import (one_line, read_decision_status, recorded as _recorded_field, sections as _record_sections,
                         write_text_atomic as _replace_locked)


QUESTIONS_DIR = "questions"


def panel_journal_path(questions_path):
    """The one panel journal at the ``.lat`` root, for a root or ``questions/`` file alike."""
    directory = Path(questions_path).parent
    if directory.name == QUESTIONS_DIR:
        directory = directory.parent
    return directory / "panel-journal.jsonl"


def _question_changes(before, after):
    before_by_id = {item["id"]: item for item in _sections(before)}
    after_by_id = {item["id"]: item for item in _sections(after)}
    changes = []
    for question_id in sorted(before_by_id.keys() | after_by_id.keys()):
        old = before_by_id.get(question_id)
        new = after_by_id.get(question_id)
        if old is None or new is None or old["raw"] != new["raw"]:
            change = {
                "id": question_id,
                "before_status": old["status"] if old else None,
                "after_status": new["status"] if new else None,
            }
            if new is not None:
                change["section_sha256"] = _section_sha256(new)
            changes.append(change)
    return changes


def _iso_time(now=None):
    value = datetime.now(timezone.utc) if now is None else now
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("time must include a UTC offset")
    return value.isoformat(timespec="seconds")


def _append_journal(
    journal_path, before, after, *, kind=None, details=None, now=None, panel_write=True,
):
    journal_path = Path(journal_path)
    journal_path.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "time": (
            datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            if now is None else now.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        ),
        "before_sha256": hashlib.sha256(before.encode("utf-8")).hexdigest(),
        "after_sha256": hashlib.sha256(after.encode("utf-8")).hexdigest(),
        # Provenance reads these hashes as proof of a panel write; an upsert must not supply one.
        "changed_questions": _question_changes(before, after) if panel_write else [],
    }
    if kind is not None:
        entry["kind"] = kind
    if details:
        entry.update(details)
    with journal_path.open("a", encoding="utf-8") as journal:
        journal.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n")
        journal.flush()
        os.fsync(journal.fileno())


def locked_replace(
    path, expected_text, new_text, *, journal_path=None, journal_details=None,
):
    """Return true after an atomic replacement, or false on content conflict."""
    path = Path(path)
    with _path_lock(path):
        try:
            current = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            current = ""
        if current != expected_text:
            return False
        _replace_locked(path, new_text)
        if journal_path is not None:
            _append_journal(
                journal_path, expected_text, new_text, details=journal_details
            )
        return True


def save_panel_edit(questions_path, expected_text, new_text):
    """Save panel text conditionally and append the standard panel journal."""
    questions_path = Path(questions_path)
    return locked_replace(
        questions_path,
        expected_text,
        new_text,
        journal_path=panel_journal_path(questions_path),
        journal_details={"questions_path": _question_key(questions_path)},
    )


# A question ID, which is also its decision record's file name.
QUESTION_ID = r"[A-Za-z0-9][A-Za-z0-9._-]*"
_SECTION_HEADER = re.compile(
    r"^## (?P<title>[^\r\n]+)\r?\n"
    rf"(?P<id>{QUESTION_ID}) · r(?P<revision>[1-9][0-9]*) · "
    r"(?P<status_label>待答|已記錄)"
    r"(?: · (?P<recorded_at>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d))?"
    r"[ \t]*\r?$",
    re.MULTILINE,
)


_ARCHIVE_HEADER = re.compile(
    r"^### 舊版 r[1-9][0-9]*（不套用至 r[1-9][0-9]*）\r?$", re.MULTILINE
)


_ANSWER_MARKER = re.compile(r"^答覆：(?P<inline>[^\r\n]*)\r?$", re.MULTILINE)


_SUBMIT_MARKER = re.compile(
    r"^- \[(?P<checked>[ xX])\] 送出[ \t]*\r?$", re.MULTILINE
)


def _normalize_newlines(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _read_text_exact(path):
    with Path(path).open("r", encoding="utf-8", newline="") as source:
        return source.read()


def _archive_match(raw):
    return _ARCHIVE_HEADER.search(raw)


def parse_questions(text):
    """Return parsed question-section dictionaries while preserving raw spans."""
    matches = list(_SECTION_HEADER.finditer(text))
    sections = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        raw = text[match.start():end]
        status_end = match.end() - match.start()
        archive = _archive_match(raw)
        current_raw = raw[:archive.start()] if archive else raw
        answer_marker = _ANSWER_MARKER.search(current_raw, status_end)
        checked_submit = next(
            (
                marker for marker in _SUBMIT_MARKER.finditer(current_raw, status_end)
                if marker.group("checked").lower() == "x"
            ),
            None,
        )
        submit_marker = (
            _SUBMIT_MARKER.search(current_raw, answer_marker.end())
            if answer_marker
            else None
        )
        body = None
        answer = None
        answer_block = ""
        answer_start = None
        answer_end = None
        checked = False
        if answer_marker and submit_marker and submit_marker.end() <= len(current_raw):
            body = _normalize_newlines(
                raw[status_end:answer_marker.start()]
            ).strip("\n")
            following_block = raw[answer_marker.end():submit_marker.start()]
            inline_answer = answer_marker.group("inline")
            if inline_answer.strip():
                following_answer = _normalize_newlines(
                    following_block
                ).removeprefix("\n").rstrip("\n")
                answer = inline_answer + (
                    f"\n{following_answer}" if following_answer else ""
                )
            else:
                answer = _normalize_newlines(following_block).strip("\n")
            answer_block = raw[answer_marker.start():submit_marker.end()]
            answer_start = answer_marker.start()
            answer_end = submit_marker.end()
            checked = submit_marker.group("checked").lower() == "x"
        status_label = match.group("status_label")
        status = "recorded" if status_label == "已記錄" else ("ready" if checked else "pending")
        sections.append({
            "id": match.group("id"),
            "title": match.group("title"),
            "revision": int(match.group("revision")),
            "status": status,
            "status_label": status_label,
            "recorded_at": match.group("recorded_at"),
            "start": match.start(),
            "end": end,
            "raw": raw,
            "body": body,
            "answer": answer,
            "answer_block": answer_block,
            "answer_start": answer_start,
            "answer_end": answer_end,
            "checked": checked,
            "malformed_submission": bool(checked_submit and not checked),
            "status_start": match.start("status_label") - match.start(),
            "status_end": match.end() - match.start(),
        })
    return sections


def malformed_submission_ids(text):
    """Return pending question IDs with a checked but unparseable submission."""
    return [
        section["id"]
        for section in parse_questions(text)
        if section["status_label"] == "待答" and section["malformed_submission"]
    ]


_sections = parse_questions


class QuestionOption(NamedTuple):
    """One selector option parsed from a current question body."""

    key: str | None
    label: str
    impact: str


class _OptionBlock(NamedTuple):
    """One option line's match, its body, and the lines it spans."""

    match: re.Match
    body: str
    first: int
    end: int


class QuestionOptions(NamedTuple):
    """Selector mode, parsed options, and a fallback reason when unavailable."""

    kind: str | None
    options: tuple
    reason: str | None


# Options are list items: "- A. label" (single) or "- [ ] label" (multi); the older
# unlisted "A. label" still parses.
_SINGLE_OPTION = re.compile(r"^(?P<listed>- )?(?P<key>[A-Z])\.\s+(?P<label>\S.*)$")


_MULTI_OPTION = re.compile(r"^(?P<listed>- )\[[ xX]\]\s+(?P<label>\S.*)$")


_RECOMMENDATION = re.compile(r"(?:\A|\n[ \t]*\n)(?P<recommendation>➡\ufe0f?)")


_DETAILS_START = "【詳細資訊】"


_DETAILS_END = "【詳細資訊結束】"


_DETAILS_MARKER = re.compile(
    rf"^(?P<marker>{_DETAILS_START}|{_DETAILS_END})[ \t]*$", re.MULTILINE
)


def _split_details(body):
    """Return ``(body without the details block, details or None)``.

    An unbalanced or out-of-order marker pair is left in the body as text;
    ``lat.py ask`` refuses such input before it is written.
    """
    markers = list(_DETAILS_MARKER.finditer(body))
    if (
        len(markers) != 2
        or markers[0].group("marker") != _DETAILS_START
        or markers[1].group("marker") != _DETAILS_END
    ):
        return body, None
    start, end = markers
    details = body[start.end():end.start()].strip("\n")
    before = body[:start.start()].rstrip("\n")
    after = body[end.end():].lstrip("\n")
    return (before + "\n\n" + after if before and after else before or after), details


def question_details(question):
    """Read the text inside the details markers, or ``None`` without a block."""
    return _split_details(question.get("body") or "")[1]


_VISUAL_MARKER = "【示意】"


# The links are the body's last lines, so the same words elsewhere stay text.
_VISUAL_LINES = re.compile(rf"(?:^{_VISUAL_MARKER}.*\n*)+\Z", re.MULTILINE)


def visual_link_error(url):
    """Why ``url`` cannot be a question's demo link, or ``None``."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return f"not a valid http or https link: {url!r}"
    if parts.scheme not in ("http", "https") or not host:
        return f"only http and https links are accepted: {url!r}"
    if " " in url or not url.isprintable():
        return f"http or https link has spaces or control characters: {url!r}"
    return None


class VisualLink(NamedTuple):
    """One demo link and, when written, the option letter and label it carries."""

    url: str
    option: str
    label: str

    @property
    def title(self):
        """What tells this link apart: ``A. 新版``, ``A``, ``新版``, or empty."""
        return ". ".join(part for part in (self.option, self.label) if part)

    @property
    def text(self):
        return f"看示意 {self.title}" if self.title else "看示意"


def _parse_visual(written):
    """Read ``[option letter|][label|]url``; a bare link may itself contain ``|``."""
    option = label = ""
    head, bar, rest = written.partition("|")
    if bar and re.fullmatch("[A-Z]", head.strip()):
        option, written = head.strip(), rest
        head, bar, rest = written.partition("|")
    if bar and visual_link_error(head.strip()) is not None:
        label, written = head.strip(), rest
    return VisualLink(written.strip(), option, label)


def _written_visuals(body):
    match = _VISUAL_LINES.search(_split_details(body)[0])
    lines = match.group().split("\n") if match else []
    return [_parse_visual(line.removeprefix(_VISUAL_MARKER).strip()) for line in lines if line]


def question_visuals(question):
    """The question's http and https demo links as ``VisualLink``, in the order written."""
    return [link for link in _written_visuals(question.get("body") or "")
            if visual_link_error(link.url) is None]


def _question_display_parts(question):
    """Split an unindented arrow paragraph from selectable content."""
    body = _split_details(question.get("body") or "")[0]
    visuals = _VISUAL_LINES.search(body)
    if visuals:
        body = body[:visuals.start()].rstrip("\n")
    marker = _RECOMMENDATION.search(body)
    if marker is None:
        return body, ""
    return (
        body[:marker.start()].rstrip("\n"),
        body[marker.start("recommendation"):].strip("\n"),
    )


def question_recommendation(question):
    """Read the original trailing recommendation, without changing stored text."""
    return _question_display_parts(question)[1]


def _option_blocks(lines, pattern):
    """Yield an ``_OptionBlock`` for each option line.

    A list-item option owns every following blank or indented line up to the
    next unindented one, as Markdown nests them, dedented and without trailing
    blank lines. An unlisted ``A.`` option owns only the indented lines right
    under it, each stripped.
    """
    index = 0
    while index < len(lines):
        match = pattern.match(lines[index])
        if match is None:
            index += 1
            continue
        listed = bool(match.group("listed"))
        end = index + 1
        while end < len(lines) and (lines[end][:1].isspace() or (listed and not lines[end])):
            end += 1
        while end > index + 1 and not lines[end - 1].strip():
            end -= 1
        owned = lines[index + 1:end]
        body = (
            textwrap.dedent("\n".join(owned)) if listed
            else "\n".join(line.strip() for line in owned)
        )
        yield _OptionBlock(match, body, index, end)
        index = end


def _option_items(lines, pattern, *, keyed):
    return tuple(
        QuestionOption(
            block.match.group("key") if keyed else None,
            block.match.group("label").strip(),
            block.body,
        )
        for block in _option_blocks(lines, pattern)
    )


def parse_question_options(question):
    """Parse selector options from one ``parse_questions`` result.

    ``- A.`` (or older ``A.``) lines produce single-select options and
    checklist lines produce multi-select options; each option's ``impact`` is
    the Markdown under it. Mixed or absent styles deliberately fall back to
    free-form input and include a user-facing reason.
    """
    lines = _question_display_parts(question)[0].splitlines()
    single = _option_items(lines, _SINGLE_OPTION, keyed=True)
    multi = _option_items(lines, _MULTI_OPTION, keyed=False)
    if single and multi:
        return QuestionOptions(None, (), "題目混用了單選與複選格式")
    if single:
        return QuestionOptions("single", single, None)
    if multi:
        return QuestionOptions("multi", multi, None)
    return QuestionOptions(None, (), "題目沒有可解析的選項")


def question_context(question):
    """Return the body without the option lines and bodies the selector lists."""
    lines = _question_display_parts(question)[0].splitlines()
    kind = parse_question_options(question).kind
    if kind is None:
        return "\n".join(lines).strip("\n")
    pattern = _SINGLE_OPTION if kind == "single" else _MULTI_OPTION
    owned = set()
    for block in _option_blocks(lines, pattern):
        owned.update(range(block.first, block.end))
    kept = []
    for number, line in enumerate(lines):
        if number in owned:
            continue
        if line or (kept and kept[-1]):
            kept.append(line)
    return "\n".join(kept).strip("\n")



class QuestionAnswer(NamedTuple):
    """One selector answer, including optional free-form text and note."""

    kind: str
    selections: tuple
    other: str
    note: str


_NOTE_LINE = re.compile(r"(?:\A|\n)備註：(?P<first>[^\n]*)(?P<rest>(?:\n[\s\S]*)?)\Z")


def _answer_text_and_note(text):
    match = _NOTE_LINE.search(text)
    if match is None:
        return text.strip("\n"), ""
    answer_text = text[:match.start()].strip("\n")
    note = match.group("first") + match.group("rest")
    return answer_text, note.strip("\n")


_SEPARATOR_AHEAD = re.compile(r"\s*(?:；|\Z)")


def _split_multi_answer(answer_text, labels):
    """Split a multi answer into (selections, other) without cutting inside a label.

    Option text may itself contain the ``；`` separator, so a known label (or its
    label without the display-only 建議 mark) is taken whole at each position,
    longest first; only text naming no option is cut at the next ``；``.
    """
    # Option order first, so equal-length texts are tried in the order the options are listed.
    known = sorted(
        [
            (index, text)
            for index, label in enumerate(labels)
            for text in dict.fromkeys((label, _answer_label(label)))
            if text
        ],
        key=lambda item: len(item[1]), reverse=True,
    )
    used = set()
    selections = []
    at = 0
    while at <= len(answer_text):
        # 其他 counts only right after a separator, as it was written.
        if answer_text.startswith("其他：", at):
            return tuple(selections), answer_text[at + len("其他："):]
        at = len(answer_text) - len(answer_text[at:].lstrip())
        whole = next(
            (
                (index, text) for index, text in known
                if index not in used
                and answer_text.startswith(text, at)
                and _SEPARATOR_AHEAD.match(answer_text, at + len(text))
            ),
            None,
        )
        if whole is None:
            end = answer_text.find("；", at)
            part = answer_text[at:] if end < 0 else answer_text[at:end]
        else:
            used.add(whole[0])
            part = whole[1]
        if part.strip():
            selections.append(part.strip())
        separator = answer_text.find("；", at + len(part))
        at = len(answer_text) + 1 if separator < 0 else separator + 1
    return tuple(selections), ""


def parse_question_answer(question):
    """Parse a current answer area into a ``QuestionAnswer`` or ``None``.

    Both V1's next-line answer and V2's same-line answer are accepted because
    ``parse_questions`` normalizes them into the question's ``answer`` value.
    """
    raw_answer = question.get("answer")
    if raw_answer is None:
        return None
    answer_text, note = _answer_text_and_note(raw_answer)
    if not answer_text:
        return None
    option_kind = parse_question_options(question).kind
    if option_kind is None:
        return QuestionAnswer("text", (), answer_text, note)
    if option_kind == "multi":
        labels = [option.label for option in parse_question_options(question).options]
        selections, other = _split_multi_answer(answer_text, labels)
        return QuestionAnswer("multi", selections, other, note)
    if answer_text.startswith("其他："):
        return QuestionAnswer("other", (), answer_text.removeprefix("其他："), note)
    if option_kind == "single":
        return QuestionAnswer("single", (answer_text,), "", note)
    raise ValueError(f"unknown option kind: {option_kind}")


class AnswerFormatError(ValueError):
    """Free-form answer or note text would read as question-file structure."""


def render_answer_area(answer, *, submitted=False):
    """Render one answer and submit checkbox in the canonical V2 format.

    Raises ``AnswerFormatError`` when free-form text contains a line that would
    be parsed as a submit box, another answer marker, a section header, or an
    old-revision header.
    """
    if answer.kind == "single":
        if len(answer.selections) != 1 or answer.other:
            raise ValueError("single answer requires exactly one selection")
        value = answer.selections[0]
    elif answer.kind == "multi":
        parts = list(answer.selections)
        if answer.other:
            parts.append(f"其他：{answer.other}")
        if not parts:
            raise ValueError("multi answer requires a selection or other text")
        value = "；".join(parts)
    elif answer.kind == "other":
        if answer.selections or not answer.other:
            raise ValueError("other answer requires only free-form text")
        value = f"其他：{answer.other}"
    elif answer.kind == "text":
        if answer.selections or not answer.other:
            raise ValueError("text answer requires only free-form text")
        value = answer.other
    else:
        raise ValueError(f"unknown answer kind: {answer.kind}")
    lines = [f"答覆：{value}"]
    if answer.note:
        note_lines = answer.note.splitlines()
        lines.append(f"備註：{note_lines[0]}")
        lines.extend(note_lines[1:])
    area = "\n".join(lines)
    if (
        _SUBMIT_MARKER.search(area)
        or len(_ANSWER_MARKER.findall(area)) > 1
        or _SECTION_HEADER.search(area)
        or _ARCHIVE_HEADER.search(area)
    ):
        raise AnswerFormatError("answer text contains a question-file structure line")
    return f"{area}\n\n- [{'x' if submitted else ' '}] 送出"


def _section_text(section):
    """Return the current-revision section without inter-section whitespace."""
    marker = _archive_match(section["raw"])
    current = section["raw"][:marker.start()] if marker else section["raw"]
    current = _normalize_newlines(current)
    return current.rstrip("\n") + "\n"


def _section_sha256(section):
    return hashlib.sha256(_section_text(section).encode("utf-8")).hexdigest()


def question_section_sha256(question):
    """Return the current-revision hash used by guarded panel writes."""
    return _section_sha256(question)


def _full_section_sha256(section):
    text = section["raw"].rstrip("\r\n") + "\n"
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _question_section(document, question_id):
    matching = [item for item in _sections(document) if item["id"] == question_id]
    if len(matching) > 1:
        raise ValueError(f"duplicate question ID: {question_id}")
    if not matching:
        raise ValueError(f"question not found: {question_id}")
    return matching[0]


_EMPTY_ANSWER_AREA = "答覆：\n\n- [ ] 送出"


def _question_still_matches(section, revision, expected_section_sha256):
    return (
        section["revision"] == revision
        and _section_sha256(section) == expected_section_sha256
    )


def write_question_answer(
    questions_path,
    question_id,
    revision,
    expected_section_sha256,
    answer,
):
    """Guard and write one answer area, preserving every other section byte-for-byte.

    Submitted or recorded questions are read-only. A stale revision or
    current-section hash returns a ``question_changed`` result without writing.
    ``answer=None`` clears the draft back to an empty answer area.
    """
    questions_path = Path(questions_path)
    with _path_lock(questions_path):
        return _write_question_answer_locked(
            questions_path, question_id, revision, expected_section_sha256, answer
        )


def _write_question_answer_locked(
    questions_path, question_id, revision, expected_section_sha256, answer
):
    document = _read_text_exact(questions_path)
    matches = [item for item in _sections(document) if item["id"] == question_id]
    if len(matches) > 1:
        raise ValueError(f"duplicate question ID: {question_id}")
    if not matches or not _question_still_matches(
        matches[0], revision, expected_section_sha256
    ):
        return {"status": "question_changed", "id": question_id}
    section = matches[0]
    if section["answer_start"] is None:
        raise ValueError(f"question has no writable answer area: {question_id}")
    if section["status_label"] == "已記錄" or section["checked"]:
        return {"status": "read_only", "id": question_id}
    replacement = (
        render_answer_area(answer, submitted=False) if answer is not None
        else _EMPTY_ANSWER_AREA
    )
    start = section["start"] + section["answer_start"]
    end = section["start"] + section["answer_end"]
    updated = document[:start] + replacement + document[end:]
    changed = updated != document
    if changed:
        _replace_locked(questions_path, updated)
        _append_journal(
            panel_journal_path(questions_path),
            document,
            updated,
            kind="answer-write",
            details={
                "questions_path": _question_key(questions_path),
                "answer_question": question_id,
            },
        )
    updated_section = _question_section(updated, question_id)
    return {
        "status": "saved",
        "id": question_id,
        "revision": revision,
        "section_sha256": _section_sha256(updated_section),
        "submitted": updated_section["checked"],
        "changed": changed,
    }


def submit_question_answers(questions_path, expected_questions):
    """Check several answered questions in one guarded write and journal entry.

    ``expected_questions`` maps each question ID to ``(revision, section_hash)``.
    If any question changed, nothing is written and all stale IDs are returned.
    """
    questions_path = Path(questions_path)
    with _path_lock(questions_path):
        return _submit_question_answers_locked(questions_path, expected_questions)


def _submit_question_answers_locked(questions_path, expected_questions, *, via=None):
    """Mark the answers submitted. ``via`` (an ``ANSWER_VIA`` dict) goes into the journal entry,
    where provenance finds it, so every recording of these answers names that source."""
    document = _read_text_exact(questions_path)
    sections = _sections(document)
    by_id = {}
    for section in sections:
        if section["id"] in by_id:
            raise ValueError(f"duplicate question ID: {section['id']}")
        by_id[section["id"]] = section
    stale = []
    selected = []
    for question_id, identity in expected_questions.items():
        revision, section_hash = identity
        section = by_id.get(question_id)
        if (
            section is None
            or section["status_label"] != "待答"
            or not _question_still_matches(section, revision, section_hash)
        ):
            stale.append(question_id)
            continue
        if section["answer_start"] is None or parse_question_answer(section) is None:
            raise ValueError(f"question has no answer to submit: {question_id}")
        selected.append(section)
    if stale:
        return {"status": "question_changed", "ids": stale}

    updated = document
    submitted_ids = []
    for section in sorted(selected, key=lambda item: item["start"], reverse=True):
        if section["checked"]:
            continue
        replacement = _SUBMIT_MARKER.sub(
            lambda match: match.group(0).replace("[ ]", "[x]", 1),
            section["answer_block"],
        )
        start = section["start"] + section["answer_start"]
        end = section["start"] + section["answer_end"]
        updated = updated[:start] + replacement + updated[end:]
        submitted_ids.append(section["id"])
    submitted_ids.sort()
    if submitted_ids:
        _replace_locked(questions_path, updated)
        _append_journal(
            panel_journal_path(questions_path),
            document,
            updated,
            kind="batch-submit",
            details={
                "questions_path": _question_key(questions_path),
                "submitted_questions": submitted_ids,
                **(via or {}),
            },
        )
    updated_by_id = {item["id"]: item for item in _sections(updated)}
    return {
        "status": "submitted",
        "question_ids": submitted_ids,
        "section_sha256": {
            question_id: _section_sha256(updated_by_id[question_id])
            for question_id in submitted_ids
        },
    }


def _journal_entry_matches_questions(entry, questions_path):
    recorded_path = entry.get("questions_path")
    if recorded_path is not None:
        return recorded_path == _question_key(questions_path)
    return Path(questions_path).name == "questions.md"


def question_provenance(
    questions_path, journal_path, question_id, *, source_questions_path=None,
):
    """Return panel provenance for one question in a questions snapshot."""
    document = Path(questions_path).read_text(encoding="utf-8")
    section = _question_section(document, question_id)
    if section["status"] != "ready":
        raise ValueError(f"question is not submitted: {question_id}")
    section_sha256 = _section_sha256(section)
    latest = None
    try:
        journal_lines = Path(journal_path).read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        raise ValueError(f"panel journal not found: {journal_path}") from None
    source_questions_path = source_questions_path or questions_path
    for line_number, line in enumerate(journal_lines, 1):
        try:
            entry = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"invalid panel journal line {line_number}: {error.msg}") from None
        if not _journal_entry_matches_questions(entry, source_questions_path):
            continue
        for change in entry.get("changed_questions", []):
            if change.get("id") == question_id:
                latest = (line_number, entry, change)
    if latest is None:
        raise ValueError(f"no panel journal entry touched question: {question_id}")
    line_number, entry, change = latest
    recorded_sha256 = change.get("section_sha256")
    if recorded_sha256 is None:
        raise ValueError(
            f"panel journal line {line_number} has no per-question section hash"
        )
    if recorded_sha256 != section_sha256:
        raise ValueError(
            f"section hash mismatch: snapshot {section_sha256}, "
            f"panel journal line {line_number} {recorded_sha256}"
        )
    return {
        "status": "ok",
        "id": question_id,
        "journal_path": str(Path(journal_path)),
        "journal_line": line_number,
        "time": entry.get("time"),
        "questions_path": _question_key(source_questions_path),
        "section_sha256": section_sha256,
        # Who sent it, when not the panel itself: see ``answer_via``.
        "via": entry.get("answer_via"),
        "request_id": entry.get("request_id"),
        # The class it was answered under and the owner's consent mark: see ``consent_class``.
        "consent_class": entry.get("consent_class"),
        "owner_consent": entry.get("owner_consent") is True,
    }


def _set_recorded_locked(
    questions_path, question_id, revision, expected_section_sha256, *, now=None,
    auto_recorded=False,
):
    document = questions_path.read_text(encoding="utf-8")
    existing = _question_section(document, question_id)
    if existing["revision"] != revision:
        raise ValueError(
            f"revision mismatch: expected r{revision}, found r{existing['revision']}"
        )
    actual_section_sha256 = _section_sha256(existing)
    if actual_section_sha256 != expected_section_sha256:
        raise ValueError(
            f"section hash mismatch: expected {expected_section_sha256}, "
            f"found {actual_section_sha256}"
        )
    recorded_at = _iso_time(now)
    status_start = existing["start"] + existing["status_start"]
    status_end = existing["start"] + existing["status_end"]
    updated = (
        document[:status_start]
        + f"已記錄 · {recorded_at}"
        + document[status_end:]
    )
    _replace_locked(questions_path, updated)
    recorded_section = _question_section(updated, question_id)
    details = {
        "questions_path": _question_key(questions_path),
        "recorded_question": question_id,
        "recorded_revision": revision,
        "recorded_at": recorded_at,
        "recorded_section_sha256": _full_section_sha256(recorded_section),
    }
    if auto_recorded:
        details["auto_recorded"] = True
    _append_journal(
        panel_journal_path(questions_path),
        document,
        updated,
        kind="set-status",
        details=details,
        now=now,
    )


ANSWERED_STATUS = "answered"
# An answer sent through the board otherwise than on its page: what its record calls the source (the
# board's Morari pass or its LINE agent pass on the user's behalf, or the user speaking to the board's
# voice assistant), and the request ID it was given there, which the answer is looked up by.
ANSWER_SOURCES = {"morari": "Morari 助理", "line": "經 LINE agent", "voice": "看板語音"}
# Whether answering a question needs the owner's consent when a service with less authority than
# the owner's own (the LINE agent pass) sends the answer: see ``consent_class``.
CONSENT_CLASSES = {"ordinary": "一般", "consent": "需要同意", "unclassified": "無法分類"}
# The sources that must say which class the question was shown as.
CLASS_CHECKED_SOURCES = ("line",)
REQUEST_ID_LINE = "- 請求編號："
_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")


def answer_via(via, request_id):
    """The journal details of an answer sent by ``via`` with ``request_id``; ``{}`` for neither."""
    if via is None and request_id is None:
        return {}
    if via not in ANSWER_SOURCES:
        raise ValueError(f"unknown answer source: {via}")
    if not isinstance(request_id, str) or not _REQUEST_ID.fullmatch(request_id):
        raise ValueError("an answer sent through a service needs a request ID of letters, "
                         "digits and . _ : - (at most 128)")
    return {"answer_via": via, "request_id": request_id}


def consent_class(decisions_path, question_id, revision):
    """The class of question ``question_id`` at ``revision``, as its decision record tells.

    ``ordinary``: the record of that revision says ``- subject: none`` and names no action.
    ``consent``: it names another subject (spending, deleting data, an account or quota,
    publishing, or any subject of the user's own list) or records an action (merge, push,
    deploy, install). ``unclassified``: there is no record, it cannot be read, it is of another
    revision or it names no subject; such a question is handled as one that needs consent.
    Only the record's own fields count, not text under a heading.
    """
    if decisions_path is None:
        return "unclassified"
    try:
        text = (Path(decisions_path) / f"{question_id}.md").read_text(encoding="utf-8")
    except (OSError, ValueError):
        return "unclassified"
    head = re.split(r"^## ", text, maxsplit=1, flags=re.MULTILINE)[0]
    if _record_revision(head) != revision:
        return "unclassified"
    found = re.findall(r"^- (subject|action):[ \t]*(.*)$", head, re.MULTILINE | re.IGNORECASE)
    subjects = [value.strip() for name, value in found if name.lower() == "subject"]
    if any(name.lower() == "action" for name, _ in found) or any(value not in ("", "none") for value in subjects):
        return "consent"
    return "ordinary" if subjects and all(value == "none" for value in subjects) else "unclassified"


def _indented(text):
    """Continuation lines of a list item, so none of them reads as a record field."""
    # A rare line break (lone CR, U+2028, form feed, NEL) is stored as a plain one.
    return re.sub(r"\n(?=[^\n])", "\n  ", "\n".join(text.splitlines()))


def _write_decision_answer(decision_path, section, answer, note, *, channel, source,
                           recorded_by, now=None, statuses=("pending",), request_id=None,
                           consented=None):
    """Append one answer to a decision record in one of ``statuses`` and mark it answered.

    ``channel`` (面板, 聊天, or a service of ``ANSWER_SOURCES``) heads the section and the
    source line; every channel shares the other lines. A service's answer also keeps its
    ``request_id``, and ``consented`` (a class of ``CONSENT_CLASSES``) when it came with the
    owner's consent mark. Returns the record's ``(previous, written)`` text, for ``_restore_decision``.
    """
    if not decision_path.parent.is_dir():
        raise ValueError(f"decisions directory does not exist: {decision_path.parent}")
    if not decision_path.exists():
        raise ValueError(f"decision record not found: {decision_path}")
    with _path_lock(decision_path):
        text = _read_text_exact(decision_path)
        status = read_decision_status(decision_path)
        if status.error:
            raise ValueError(f"decision record status unreadable: {status.error}")
        if status.status not in statuses:
            raise ValueError(f"decision record is not {' or '.join(statuses)} "
                             f"(status: {status.status})")
        version = _record_revision(text)
        if version is not None and version != section["revision"]:
            raise ValueError(
                f"decision record is at r{version}, question at r{section['revision']}"
            )
        status_line = re.search(r"^- status:.*$", text, re.MULTILINE | re.IGNORECASE)
        lines = [
            f"## 答覆（r{section['revision']}，{channel}，{_iso_time(now)}）",
            "",
            f"- 題目：{section['id']} r{section['revision']}",
            f"- 答覆：{_indented(answer)}",
        ]
        if note:
            lines.append(f"- 備註：{_indented(note)}")
        lines += [
            f"- 來源：{channel}，{source}",
            *([f"{REQUEST_ID_LINE}{request_id}"] if request_id else []),
            *([f"- 擁有者同意：已帶同意標記（題目分類：{CONSENT_CLASSES[consented]}）"]
              if consented in CONSENT_CLASSES else []),
            f"- 記錄：{recorded_by}；答覆的意思與核准範圍由主控判斷後補寫",
        ]
        updated = (
            text[:status_line.start()] + f"- status: {ANSWERED_STATUS}" + text[status_line.end():]
        ).rstrip("\n") + "\n\n" + "\n".join(lines) + "\n"
        _replace_locked(decision_path, updated)
        return text, updated


def _list_item_value(lines, at, prefix):
    """The value of the list item at ``lines[at]``, with its continuation lines (``_indented``)."""
    value = [lines[at][len(prefix):]]
    for line in lines[at + 1:]:
        # ``_indented`` keeps an empty line empty; what follows it is still the value.
        if line.strip() and not line.startswith("  "):
            break
        value.append(line[2:])
    return "\n".join(value).rstrip("\n")


def find_request_answer(decisions_path, request_id, source=None):
    """The answer a decision record in ``decisions_path`` keeps under ``request_id``, and the
    names of the records that could not be read, as ``(found, unreadable)``.

    ``found`` is None, or ``id``, ``revision``, ``answer``, ``note`` and ``source`` (the
    channel); the latest such answer section wins. With ``source`` (a channel of
    ``ANSWER_SOURCES``) only an answer of that channel counts. A directory that is not there is unreadable
    as a whole (``["*"]``): it may hold the answer.
    """
    if not _REQUEST_ID.fullmatch(request_id or ""):
        return None, []
    if not Path(decisions_path).is_dir():
        return None, ["*"]
    wanted = f"{REQUEST_ID_LINE}{request_id}"
    heading = re.compile(r"^## 答覆（r(?P<revision>\d+)，(?P<channel>[^，]+)，")
    found = None
    unreadable = []
    for path in sorted(Path(decisions_path).glob("*.md")):
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            unreadable.append(path.stem)
            continue
        if wanted not in text:
            continue
        lines = text.split("\n")
        starts = [at for at, line in enumerate(lines) if line.startswith("## ")] + [len(lines)]
        for start, end in zip(starts, starts[1:]):
            match = heading.match(lines[start])
            section = lines[start:end]
            if not match or wanted not in section or (source and match["channel"] != source):
                continue
            answer = note = ""
            for at, line in enumerate(section):
                if line.startswith("- 答覆："):
                    answer = _list_item_value(section, at, "- 答覆：")
                elif line.startswith("- 備註："):
                    note = _list_item_value(section, at, "- 備註：")
            found = {"id": path.stem, "revision": int(match["revision"]), "answer": answer,
                     "note": note, "source": match["channel"]}
    return found, unreadable


def _restore_decision(decision_path, written, previous):
    """Undo ``_write_decision_answer`` unless the record changed since."""
    with _path_lock(decision_path):
        if _read_text_exact(decision_path) != written:
            return False
        _replace_locked(decision_path, previous)
        return True


# Delegated decisions reach the user on the review page, never as a panel question, so an
# override of one is recorded without a question section.
REVIEW_STATUSES = ("proxy-confirmed", "assumed", "prototype-decided")


def _record_review_answer(decision_path, question_id, text, source, *, now=None):
    revision = _record_revision(_read_text_exact(decision_path)) or 1
    _write_decision_answer(
        decision_path, {"id": question_id, "revision": revision}, text, "", channel="聊天",
        source=f"{source}（回顧項目）", recorded_by="由 question record-chat 記錄", now=now,
        statuses=REVIEW_STATUSES)
    return {"id": question_id, "revision": revision, "status": ANSWERED_STATUS,
            "section_sha256": None}


def record_chat_answer(questions_path, decisions_path, question_id, text, source, *, now=None):
    """Record a chat answer the way a panel submit is recorded, then mark the question.

    The question's current section is read once under the questions lock; the record
    must be pending at the same revision, and the question is marked recorded only if
    that section is unchanged, else the record is put back. ``text`` is kept verbatim.
    """
    if not text.strip():
        raise ValueError("--text must not be blank")
    if not source.strip():
        raise ValueError("--source must not be blank")
    decision_path = Path(decisions_path) / f"{question_id}.md"
    if decision_path.is_file() and read_decision_status(decision_path).status in REVIEW_STATUSES:
        return _record_review_answer(decision_path, question_id, text, source, now=now)
    questions_path = Path(questions_path)
    with _path_lock(questions_path):
        document = _read_text_exact(questions_path)
        section = _question_section(document, question_id)
        if section["status"] == "recorded":
            raise ValueError(f"question {question_id} r{section['revision']} is already recorded")
        section_sha256 = _section_sha256(section)
        previous, written = _write_decision_answer(
            decision_path, section, text, "", channel="聊天",
            source=f"{source}，section_sha256 {section_sha256}",
            recorded_by="由 question record-chat 記錄", now=now)
        try:
            _set_recorded_locked(questions_path, question_id, section["revision"],
                                 section_sha256, now=now)
        except (OSError, ValueError) as error:
            # The mark may be written with its journal entry missing; undo both halves.
            if _read_text_exact(questions_path) != document:
                _replace_locked(questions_path, document)
            if not _restore_decision(decision_path, written, previous):
                raise ValueError(f"the question could not be marked recorded: {error}; "
                                 f"{decision_path} already has the answer") from error
            raise
    _book_approved_charge(decision_path)
    return {"id": question_id, "revision": section["revision"], "status": ANSWERED_STATUS,
            "section_sha256": section_sha256}


def _book_approved_charge(decision_path):
    """Count a charge the answer approves (lat_spend). The answer stays recorded when this fails."""
    try:
        import lat_spend
        lat_spend.book_user(decision_path)
    except (ImportError, OSError, ValueError) as error:
        print(f"{decision_path.stem}: the approved charge was not booked: {error}; "
              f"run preauth book-spend --source {decision_path.stem}", file=sys.stderr)


def _record_submitted_answers(questions_path, question_ids, decisions_path, unknown, *, now=None):
    """Record each submitted answer in its decision record and mark the question recorded.

    Each answer gets the same check as ``question_provenance``; its verbatim
    answer, note and source are appended to the bound controller's
    ``<decisions>/<ID>.md``, whose status becomes ``answered``. Returns one
    outcome per ID with ``id``, ``revision``, ``answer``, ``note`` and
    ``recorded``; an answer that is not recorded stays submitted and its
    outcome has a ``reason``, also journaled for the notification. Never
    raises: what the answer means is left to the controller.
    """
    questions_path = Path(questions_path)
    journal_path = panel_journal_path(questions_path)
    outcomes = []
    try:
        with _path_lock(questions_path):
            for question_id in question_ids:
                outcomes.append(_record_answer_locked(
                    questions_path, journal_path, question_id, decisions_path, unknown, now
                ))
            failed = {
                item["id"]: {"reason": item["reason"], "section_sha256": item["section_sha256"]}
                for item in outcomes if not item["recorded"] and "section_sha256" in item
            }
            if failed:
                document = _read_text_exact(questions_path)
                _append_journal(
                    journal_path, document, document, kind="auto-record",
                    details={"questions_path": _question_key(questions_path),
                             "not_recorded": failed},
                    now=now, panel_write=False,
                )
    except (OSError, ValueError) as error:
        done = {item["id"] for item in outcomes}
        outcomes += [
            {"id": question_id, "recorded": False, "reason": str(error)}
            for question_id in question_ids if question_id not in done
        ]
    for item in outcomes:
        item.pop("section_sha256", None)
    return outcomes


def _record_answer_locked(questions_path, journal_path, question_id, decisions_path, unknown, now):
    try:
        section = _question_section(_read_text_exact(questions_path), question_id)
    except (OSError, ValueError) as error:
        return {"id": question_id, "recorded": False, "reason": str(error)}
    answer, note = _answer_text_and_note(section["answer"] or "")
    outcome = {
        "id": question_id, "revision": section["revision"], "answer": answer, "note": note,
        "recorded": False, "section_sha256": _section_sha256(section),
    }
    try:
        if decisions_path is None:
            raise ValueError(unknown)
        proof = question_provenance(questions_path, journal_path, question_id)
        decision_path = decisions_path / f"{question_id}.md"
        via = proof.get("via")
        previous, written = _write_decision_answer(
            decision_path, section, answer, note,
            channel=ANSWER_SOURCES[via] if via in ANSWER_SOURCES else "面板",
            source=f"{proof['journal_path']} 第 {proof['journal_line']} 行，"
                   f"time {proof['time']}，section_sha256 {proof['section_sha256']}",
            recorded_by="送出時由 lat-panel 自動記錄", now=now,
            request_id=proof.get("request_id") if via in ANSWER_SOURCES else None,
            consented=proof.get("consent_class") if proof.get("owner_consent") else None)
    except (OSError, ValueError, AttributeError, TypeError) as error:
        # The last two: a journal line that is JSON but not an entry.
        outcome["reason"] = str(error)
        return outcome
    try:
        _set_recorded_locked(
            questions_path, question_id, section["revision"], proof["section_sha256"],
            now=now, auto_recorded=True,
        )
    except (OSError, ValueError) as error:
        # Put the record back to pending, so the manual steps can record this answer.
        try:
            restored = _restore_decision(decision_path, written, previous)
        except OSError:
            restored = False
        outcome["reason"] = f"the question could not be marked recorded: {error}" + (
            "" if restored else f"; {decision_path} already has the answer and status answered"
        )
        return outcome
    outcome["recorded"] = True
    _book_approved_charge(decision_path)
    return outcome




def _record_revision(text):
    """A record text's ``- version: r<N>`` number, or None without a readable one."""
    match = re.search(r"^- version:\s*r([0-9]+)\b", text, re.MULTILINE | re.IGNORECASE)
    return int(match.group(1)) if match else None


def _recorded_hashes(journal_path, questions_path):
    hashes = {}
    try:
        lines = Path(journal_path).read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return hashes
    for line_number, line in enumerate(lines, 1):
        try:
            entry = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"invalid panel journal line {line_number}: {error.msg}") from None
        if (
            _journal_entry_matches_questions(entry, questions_path)
            and entry.get("kind") == "set-status"
            and entry.get("recorded_question")
        ):
            hashes[entry["recorded_question"]] = entry.get("recorded_section_sha256")
    return hashes


def _archive_path(questions_path):
    questions_path = Path(questions_path)
    return questions_path.with_name(f"{questions_path.stem}-archive{questions_path.suffix}")


def _decision_state(decision_path):
    try:
        status = read_decision_status(decision_path)
    except FileNotFoundError:
        return "missing-decision"
    except (OSError, UnicodeError):
        return "unreadable-decision"
    if status.error:
        return "unreadable-decision"
    return "pending" if status.status == "pending" else "decision-not-pending"




def _append_archive(path, sections, *, exact_match=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    existing = ""
    if path.exists():
        existing = _read_text_exact(path) if exact_match else path.read_text(encoding="utf-8")
    additions = [section for section in sections if section not in existing]
    if not additions:
        return
    separator = "" if not existing or existing.endswith("\n\n") else "\n"
    with path.open("a", encoding="utf-8") as archive:
        archive.write(separator + "".join(additions))
        archive.flush()
        os.fsync(archive.fileno())


def archive_recorded_questions(
    questions_path, older_than, *, expected_text=None, now=None, keep=()
):
    """Move unchanged recorded sections older than ``older_than`` seconds.

    Question IDs in ``keep`` stay. Returns archived question IDs. If ``expected_text`` no longer matches the
    file, returns ``None`` without changing either file.
    """
    questions_path = Path(questions_path)
    current_time = datetime.now(timezone.utc) if now is None else now
    if current_time.tzinfo is None or current_time.utcoffset() is None:
        raise ValueError("time must include a UTC offset")
    journal_path = panel_journal_path(questions_path)
    archive_path = _archive_path(questions_path)
    with _path_lock(questions_path):
        document = questions_path.read_text(encoding="utf-8")
        if expected_text is not None and document != expected_text:
            return None
        recorded_hashes = _recorded_hashes(journal_path, questions_path)
        eligible = []
        for section in _sections(document):
            if section["status"] != "recorded" or not section["recorded_at"] or section["id"] in keep:
                continue
            recorded_at = datetime.fromisoformat(section["recorded_at"])
            if (current_time - recorded_at).total_seconds() <= older_than:
                continue
            if recorded_hashes.get(section["id"]) != _full_section_sha256(section):
                continue
            eligible.append(section)
        if not eligible:
            return []
        archived_ids = [section["id"] for section in eligible]
        archived_raw = [section["raw"] for section in eligible]
        kept = []
        cursor = 0
        for section in eligible:
            kept.append(document[cursor:section["start"]])
            cursor = section["end"]
        kept.append(document[cursor:])
        updated = "".join(kept)
        _append_archive(archive_path, archived_raw)
        _replace_locked(questions_path, updated)
        _append_journal(
            journal_path,
            document,
            updated,
            kind="archive-recorded",
            details={
                "questions_path": _question_key(questions_path),
                "archived_questions": archived_ids,
                "archive_path": str(archive_path),
            },
            now=now,
        )
        return archived_ids


def _read_panel(path):
    try:
        return _read_text_exact(path)
    except FileNotFoundError:
        return ""


def _submitted(section):
    return section["status"] != "pending" or section["malformed_submission"]


# How the board tells a withdrawn question from an answered one (board/src/lib/board/types.ts).
WITHDRAWN = "已撤回，沒有答覆。"


def _typed_text(section):
    """Everything the user typed into a section: the answer area and what stands after it."""
    archive = _archive_match(section["raw"])
    current = section["raw"][:archive.start()] if archive else section["raw"]
    if section["answer_start"] is None:  # The answer area is damaged, so nothing tells what is typed.
        return one_line(current[section["status_end"]:])
    return one_line(f"{section['answer']}\n{current[section['answer_end']:]}")


def _withdrawn_section(section, reason, at):
    """The question as the archive keeps it, so the board lists it among the processed ones."""
    note = ""
    if typed := _typed_text(section):
        # A sent one was sent between the two halves of a withdrawal.
        kind = "撤回後才送出、沒有採用的答覆" if section["checked"] else "使用者打了字但沒有送出，不是答覆"
        note = f"備註：{kind}：{typed}\n"
    body = f"{section['body']}\n\n" if section["body"] else ""
    return (f"## {section['title']}\n{section['id']} · r{section['revision']} · 已記錄 · {at}\n\n{body}"
            f"答覆：{WITHDRAWN}原因：{one_line(reason)}\n{note}\n- [x] 送出\n\n")


def withdraw_question(questions_paths, decision_path, reason, source, *, voting=False, now=None):
    """Withdraw a pending question, which is neither an answer nor consent.

    The record changes first, so a question left on a panel by an interruption takes no answer; a
    rerun finishes it with the first reason, source and time. ``questions_paths`` are the panel files
    that may list it. ``voting`` also takes a question the advisors still vote on. Returns what the
    user had typed without sending it, or ``""``.
    """
    if not reason.strip() or not source.strip():
        raise ValueError("--reason and --source must not be blank")
    decision_path = Path(decision_path)
    question_id = decision_path.stem
    if not decision_path.is_file():
        raise ValueError(f"decision record not found: {decision_path}")
    with ExitStack() as locks:
        for path in sorted(set(map(Path, questions_paths))):
            locks.enter_context(_path_lock(path))
        locks.enter_context(_path_lock(decision_path))
        listed = []
        for path in sorted(set(map(Path, questions_paths))):
            document = _read_panel(path)
            if any(item["id"] == question_id for item in _sections(document)):
                listed.append((path, document, _question_section(document, question_id)))
        text = _read_text_exact(decision_path)
        header = text.split("\n## ", 1)[0]
        status = read_decision_status(decision_path)
        if status.status == "pending":
            if any(_submitted(section) for _, _, section in listed):
                raise ValueError(f"{question_id} has an answer the user already sent. Record that answer first "
                                 "(references/questions.md); it cannot be withdrawn")
            if not voting and re.search(r"^- advisor: voting$", header, re.MULTILINE):
                raise ValueError(f"The advisors' vote on {question_id} is still running; it is not the user's yet")
            status_line = re.search(r"^- status:.*$", text, re.MULTILINE | re.IGNORECASE)
            text = (text[:status_line.start()] + "- status: withdrawn" + text[status_line.end():]).rstrip("\n") + (
                f"\n\n## 撤回\n\n- 原因：{_indented(reason.strip())}\n- 依據：{_indented(source.strip())}\n"
                f"- 時間：{_iso_time(now)}\n")
            _replace_locked(decision_path, text)
        elif status.status != "withdrawn" or not listed:
            raise ValueError(f"{question_id} is not pending (status: {status.status or status.error}); "
                             "only a pending question can be withdrawn")
        kept = (_record_sections(text, "撤回") or [[]])[-1]
        reason = _recorded_field(kept, "- 原因：") or reason
        at = _recorded_field(kept, "- 時間：") or _iso_time(now)
        typed = "，".join(filter(None, (_typed_text(section) for _, _, section in listed if not section["checked"])))
        for path, document, section in listed:
            archive_path = _archive_path(path)
            _append_archive(archive_path, [_withdrawn_section(section, reason, at)])
            updated = document[:section["start"]] + document[section["end"]:]
            _replace_locked(path, updated)
            _append_journal(panel_journal_path(path), document, updated, kind="withdraw", details={
                "questions_path": _question_key(path), "withdrawn_question": question_id,
                "archive_path": str(archive_path)}, now=now)
        return typed


def move_waiting_questions(source, target, asked):
    """Move waiting questions to the successor's panel. ``asked`` maps each ID to when it was asked.
    A submitted answer stays: its proof names the file it was sent from. Returns the moved IDs."""
    source, target = Path(source), Path(target)
    if _question_key(source) == _question_key(target):
        return []
    with ExitStack() as locks:
        for path in sorted((source, target)):
            locks.enter_context(_path_lock(path))
        document, received = _read_panel(source), _read_panel(target)
        moving = [item for item in _sections(document) if item["id"] in asked and not _submitted(item)]
        present = {item["id"] for item in _sections(received)}
        for section in moving:
            if section["id"] in present:
                continue
            before = received
            received = (received.rstrip("\n") + "\n\n" if received else "") + section["raw"].rstrip("\n") + "\n"
            _append_journal(panel_journal_path(target), before, received, kind="upsert", panel_write=False,
                            details={"questions_path": _question_key(target), "upsert_question": section["id"],
                                     "revision": section["revision"]}, now=asked[section["id"]])
        if moving:
            _replace_locked(target, received)
            for section in reversed(moving):
                document = document[:section["start"]] + document[section["end"]:]
            _replace_locked(source, document)
        return [section["id"] for section in moving]


def _question_key(questions_path):
    return str(Path(questions_path).expanduser().resolve())


_RECOMMENDED = "（建議）"


def _answer_label(label):
    """Option text as the panel writes it to the answer area, without 建議."""
    return label.removesuffix(_RECOMMENDED).rstrip()


def _option_letters(parsed):
    """Option letters per 題目格式: the file's keys, or A, B, … with none past Z."""
    if parsed.kind == "single":
        return [option.key for option in parsed.options]
    return [
        chr(ord("A") + index) if index < 26 else ""
        for index in range(len(parsed.options))
    ]


REPORT_RETENTION = timedelta(days=30)


_REPORT_TAGS = {"DECIDE", "HELP", "DONE", "NO REPLY", ""}


_REPORT_TEXT_FIELDS = ("session_id", "hcom_name", "workspace", "client", "summary", "message")


def _report_time(line):
    """When a complete report record was issued, as the board reads it; None otherwise."""
    try:
        item = json.loads(line)
    except (ValueError, UnicodeDecodeError):
        return None
    if not (
        isinstance(item, dict)
        and isinstance(item.get("time"), str)
        and all(isinstance(item.get(field), str) for field in _REPORT_TEXT_FIELDS)
        and type(item.get("round")) in (int, float)
        and isinstance(item.get("final"), bool)
        and isinstance(item.get("tag"), str)
        and item["tag"] in _REPORT_TAGS
    ):
        return None
    try:
        time = datetime.fromisoformat(item["time"])
    except ValueError:
        return None
    return time if time.tzinfo else time.replace(tzinfo=timezone.utc)


def _report_expired(path, now):
    """Whether the newest complete record in a report file is past retention. A file
    without one, or one that is gone, is not; one that cannot be read raises OSError."""
    try:
        with path.open("rb") as stream:
            times = [time for time in map(_report_time, stream) if time is not None]
    except FileNotFoundError:
        return False
    return bool(times) and now - max(times) >= REPORT_RETENTION


def prune_reports(directory, now, sessions):
    """Delete the ``<session-id>.jsonl`` report file in ``directory``, and the
    ``<session-id>.duty.json`` duty file beside it, of each of
    ``sessions`` whose newest complete record was issued ``REPORT_RETENTION`` or
    more before ``now``. Only the sessions the caller names are looked at: the
    board clears their read and archive state before it asks.

    Each file is checked again while holding ``<session-id>.lock`` without
    waiting, the lock the turn-end hook appends under; a busy lock leaves the file
    for a later run. The lock file is never deleted: a hook already waiting on it
    and one arriving after the deletion must keep sharing the one lock. Returns
    the session IDs whose file was deleted, and ``{"session_id", "reason"}`` for
    each file that could not be read, locked or deleted for another reason; those
    are left for a later run and do not stop the others.
    """
    directory = Path(directory)
    deleted, failed = [], []
    for session_id in sessions:
        path = directory / f"{session_id}.jsonl"
        if path.parent != directory or not session_id or session_id.startswith("."):
            failed.append({"session_id": session_id, "reason": "not a report file name"})
            continue
        try:
            if not _report_expired(path, now):
                continue
            with path.with_suffix(".lock").open("a") as lock:
                try:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                if _report_expired(path, now):
                    path.unlink()
                    directory.joinpath(f"{session_id}.duty.json").unlink(missing_ok=True)
                    deleted.append(session_id)
        except OSError as error:
            failed.append({"session_id": session_id, "reason": str(error)})
    return deleted, failed
