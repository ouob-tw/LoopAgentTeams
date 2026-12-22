"""Board question and answer JSON assembly."""

import json
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time

from questions import (
    QuestionAnswer,
    _RECOMMENDED,
    _answer_label,
    _answer_text_and_note,
    _archive_path,
    _journal_entry_matches_questions,
    _option_letters,
    _path_lock,
    _question_key,
    _question_section,
    _read_text_exact,
    _section_sha256,
    _sections,
    _submit_question_answers_locked,
    _write_question_answer_locked,
    ANSWER_SOURCES,
    CLASS_CHECKED_SOURCES,
    CONSENT_CLASSES,
    answer_via,
    consent_class,
    find_request_answer,
    panel_journal_path,
    parse_question_answer,
    parse_question_options,
    question_context,
    question_details,
    question_recommendation,
    question_visuals,
    render_answer_area,
)
from bindings import (
    _binding_decisions_path,
    _bound_decisions_path,
    _notification_path,
    _read_pending,
    _send_notification,
    _submitted_answers,
    _undelivered_answers,
    controller_questions_path,
    controller_bindings,
    list_bindings,
    mark_notification_pending,
    notification_is_pending,
    record_submitted_answers,
    send_pending_notification,
    session_record,
)
from lat_preauth import run_cli

LEDGER_TOOL = Path(__file__).resolve().parent / "ledger_view.py"
UNATTENDED_TOOL = Path(__file__).resolve().parent / "grants.py"
# A read waits for a ledger's writer, which may hold its lock while checking evidence. Each read
# and the whole batch stay inside the time the board gives the helper, so one held ledger fails
# alone instead of taking the others with it.
LEDGER_READ_SECONDS = 3
LEDGERS_SECONDS = 8
_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


def _asked_times(questions_path):
    """Map ``(question ID, revision)`` to the time its upsert was journaled.

    An ``-archive`` file's questions were asked in its source file, under that file's path.
    """
    questions_path = Path(questions_path)
    paths = [questions_path]
    if questions_path.stem.endswith("-archive"):
        paths.append(questions_path.with_name(questions_path.stem.removesuffix("-archive") + questions_path.suffix))
    times = {}
    try:
        lines = panel_journal_path(questions_path).read_text(encoding="utf-8").splitlines()
    except (OSError, ValueError):
        return times
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            isinstance(entry, dict)
            and entry.get("kind") == "upsert"
            and isinstance(entry.get("upsert_question"), str)
            and isinstance(entry.get("revision"), int)
            and any(_journal_entry_matches_questions(entry, path) for path in paths)
        ):
            times[entry["upsert_question"], entry["revision"]] = entry.get("time")
    return times


def _board_question(section, asked_times):
    parsed = parse_question_options(section)
    letters = _option_letters(parsed)
    answer, note = _answer_text_and_note(section["answer"] or "")
    question = {
        "id": section["id"],
        "revision": section["revision"],
        "status": "submitted" if section["status"] == "ready" else section["status"],
        "title": section["title"],
        "context": question_context(section),
        "details": question_details(section),
        "kind": parsed.kind or "text",
        "options": [
            {
                "letter": letter,
                "label": _answer_label(option.label),
                "impact": option.impact,
                "recommended": option.label.endswith(_RECOMMENDED),
            }
            for letter, option in zip(letters, parsed.options)
        ],
        "recommendation": question_recommendation(section),
        "answer": answer,
        "note": note,
        "asked_at": asked_times.get((section["id"], section["revision"])),
        "recorded_at": section["recorded_at"],
        "section_sha256": _section_sha256(section),
    }
    visuals = question_visuals(section)
    if visuals:
        question["visuals"] = [link.url for link in visuals]
        if any(link.title for link in visuals):
            question["visual_labels"] = [link.title for link in visuals]
    return question


def _unique_sections(document):
    sections = _sections(document)
    seen = set()
    for section in sections:
        if section["id"] in seen:
            raise ValueError(f"duplicate question ID: {section['id']}")
        seen.add(section["id"])
    return sections


def board_questions(questions_path):
    """Return the current revision of each question in one questions file.

    The file need not belong to a bound controller: the board reads what an
    ended controller left behind this way. A file that does not exist has no
    questions.
    """
    try:
        document = Path(questions_path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    asked_times = _asked_times(questions_path)
    return [
        _board_question(section, asked_times) for section in _unique_sections(document)
    ]


def _answered_questions(questions_path):
    """The answered questions of this file and its archive."""
    latest = {}
    # The archive holds older sections than the file; a later section of an ID replaces any
    # earlier one, and one that is not an answered, recorded question leaves nothing for it.
    questions = Path(questions_path)
    for path in (_archive_path(questions), questions):
        try:
            document = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        for section in _sections(document):
            latest.pop(section["id"], None)
            answer, _ = _answer_text_and_note(section["answer"] or "")
            if section["status"] == "recorded" and answer:
                latest[section["id"]] = section
    asked_times = _asked_times(questions)
    return [_board_question(section, asked_times) for section in latest.values()]


def board_answered(questions_paths, controllers=()):
    """Return the answered questions each questions file and its archive hold.

    The files are ``questions_paths``, then the file of each ``(workspace,
    hcom_name)`` in ``controllers`` as ``controller_questions_path`` names it;
    those entries also carry their ``workspace`` and ``hcom_name``, so the board
    finds an unbound controller's file without naming it itself. Each file gets
    the latest section of every question ID in it or its ``-archive`` file when
    that section is recorded with an answer. A file that cannot be read, or a
    name that makes no file name, sets only its own ``error``; a file that does
    not exist has no questions.
    """
    files = []
    for path in questions_paths:
        files.append(_answered_entry(path, {"questions_path": str(path)}))
    for workspace, hcom_name in controllers:
        entry = {"questions_path": None, "workspace": workspace, "hcom_name": hcom_name}
        try:
            path = controller_questions_path(workspace, hcom_name)
        except (OSError, ValueError) as error:
            files.append({**entry, "questions": [], "error": str(error)})
            continue
        files.append(_answered_entry(path, {**entry, "questions_path": str(path)}))
    return files


def _answered_entry(path, entry):
    try:
        return {**entry, "questions": _answered_questions(path), "error": None}
    except (OSError, ValueError) as error:
        return {**entry, "questions": [], "error": str(error)}


def _notification_owed(questions_path, state_dir):
    try:
        return bool(_undelivered_answers(questions_path, state_dir=state_dir))
    except OSError:
        # Nothing can show that a notification was delivered.
        return bool(_submitted_answers(questions_path))


def board_controllers(*, config_dir=None, state_dir=None):
    """Return every bound controller with the current revision of each question.

    A binding without a session record is left out: its controller belongs to a LAT that is gone.

    A questions file that cannot be read sets only its own controller's
    ``error``; a controller that has not asked anything yet has no questions.
    ``notification_pending`` is true for a stored pending notification and for
    a submitted answer that no delivered notification covers, so an answer
    whose pending notification could not be stored still shows as not notified.
    Each question carries its ``consent_class`` (``questions.consent_class``), read here with
    its revision; without a session record every one is ``unclassified``.
    """
    state_path = _notification_path(state_dir)
    try:
        with _path_lock(state_path):
            pending = _read_pending(state_path)
    except OSError:
        # The state cannot be used at all; the question files still tell what is owed.
        pending = {}
    controllers = []
    for binding in controller_bindings(config_dir=config_dir, include_inactive=True):
        if binding.get("session_status") == "inactive":
            controllers.append({**binding, "notification_pending": False, "error": None, "questions": []})
            continue
        controller = {
            **binding,
            "notification_pending": (
                _question_key(binding["questions_path"]) in pending
                or _notification_owed(binding["questions_path"], state_dir)
            ),
            "error": None,
            "questions": [],
        }
        try:
            controller["questions"] = board_questions(binding["questions_path"])
        except (OSError, ValueError) as error:
            controller["error"] = str(error)
        try:
            decisions = _binding_decisions_path(binding)
        except (KeyError, TypeError, ValueError, OSError):
            decisions = None
        for question in controller["questions"]:
            question["consent_class"] = consent_class(decisions, question["id"], question["revision"])
        controllers.append(controller)
    return controllers


_TIME_UP = "這次重讀的時間用完了，下次重讀再試"


def board_ledgers(controllers, seconds=LEDGERS_SECONDS):
    """``board_ledger`` of each (workspace, session ID), read side by side.

    Returns after ``seconds`` at most: a read not done by then is an error. The workers are
    daemon threads, so one still stuck does not keep the helper from exiting.
    """
    results = _side_by_side(controllers, board_ledger, seconds)
    return [result or {"session_id": session_id, "status": "error", "reason": _TIME_UP}
            for result, (_, session_id) in zip(results, controllers)]


def _side_by_side(controllers, read, seconds):
    """``read(workspace, session ID, deadline=…)`` of each controller on up to 8 daemon threads;
    None for a read not done within ``seconds``, so one stuck read does not keep the helper."""
    deadline = time.monotonic() + seconds
    results = [None] * len(controllers)
    pending = queue.SimpleQueue()
    for index in range(len(controllers)):
        pending.put(index)

    def work():
        while True:
            try:
                index = pending.get_nowait()
            except queue.Empty:
                return
            results[index] = read(*controllers[index], deadline=deadline)

    workers = [threading.Thread(target=work, daemon=True) for _ in range(min(8, len(controllers)))]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(max(0, deadline - time.monotonic()))
    return list(results)


def unattended_tool(args, *, timeout):
    """Run ``grants.py <args>``: its one JSON object, also on a refusal; an error
    it could not print as JSON becomes ``status: error`` with its message."""
    command = [sys.executable, str(UNATTENDED_TOOL), *args]
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"status": "error", "reason": f"lat-unattended 逾時（{timeout:.0f} 秒）"}
    try:
        payload = json.loads(result.stdout)
    except ValueError:
        payload = None
    if isinstance(payload, dict) and isinstance(payload.get("status"), str):
        return payload
    reason = result.stderr.strip().splitlines()[-1:] or [f"lat-unattended 結束碼 {result.returncode}"]
    return {"status": "error", "reason": reason[0]}


def board_unattended(controllers, seconds=LEDGERS_SECONDS):
    """``lat-unattended status`` of each (workspace, session ID), read side by side: its mode, the
    layer it comes from, the grant in effect, the draft, and the files to watch."""
    def read(workspace, session_id, *, deadline):
        left = min(LEDGER_READ_SECONDS, deadline - time.monotonic())
        if not _SESSION_ID.fullmatch(session_id):
            return {"session_id": session_id, "status": "error", "reason": f"不是 session ID：{session_id}"}
        if left <= 0:
            return {"session_id": session_id, "status": "error", "reason": _TIME_UP}
        result = unattended_tool(["status", f"--workspace={workspace}", f"--session-id={session_id}"],
                                 timeout=left)
        if result.get("status") == "ok":
            # The round may have a review, with a grant or not (advisor settlements, #984): its
            # summary rides with the status, and its file joins the files to watch, so a change to
            # it reaches the board's pages.
            result["review"], path = review_summary(workspace, session_id, deadline - time.monotonic())
            if path and path not in result["files"]:
                result["files"].append(path)
        return {**result, "session_id": session_id}

    results = _side_by_side(controllers, read, seconds)
    return [result or {"session_id": session_id, "status": "error", "reason": _TIME_UP}
            for result, (_, session_id) in zip(results, controllers)]


DELEGATED_KINDS = ("proxy-confirmed", "assumed", "prototype-decided")
CARD_FIELDS = ("id", "kind", "title", "question", "decision", "opinions", "revert_to", "checks",
               "sample", "state", "state_label", "grant_version")


def round_delegated_cards(view):
    """Every 代決 of the round, also those a grant ending took off the controller page: the review
    tab counts and marks them seen (#984). The page's strip still uses ``delegated_cards``."""
    items = view.get("items") if isinstance(view.get("items"), list) else []
    return [{key: item.get(key) for key in CARD_FIELDS} for item in items
            if isinstance(item, dict) and item.get("kind") in DELEGATED_KINDS]


def delegated_cards(view):
    """The round's delegated decisions as the board's 代決 cards (#663), in the review's order.
    A grant ending (anything but an ``update``, which supersedes its version) takes every card
    made under that version or an earlier one off the controller page, and a later grant in the
    same round does not bring them back; only the review keeps them."""
    goals = view.get("goals") if isinstance(view.get("goals"), list) else []
    ends = [goal.get("version") for goal in goals
            if isinstance(goal, dict) and (goal.get("ended_at") or goal.get("end_reason")) and goal.get("end_reason") != "superseded"
            and isinstance(goal.get("version"), int)]
    last_end = max(ends, default=0)
    items = view.get("items") if isinstance(view.get("items"), list) else []
    return [{key: item.get(key) for key in CARD_FIELDS} for item in items
            if isinstance(item, dict) and item.get("kind") in DELEGATED_KINDS
            and isinstance(item.get("grant_version"), int) and item["grant_version"] > last_end]


def settlement_cards(view):
    """The round's advisor-resolved decisions as cards (#984): the review tab lists them with or
    without an unattended grant."""
    items = view.get("settlements") if isinstance(view.get("settlements"), list) else []
    return [{key: item.get(key) for key in CARD_FIELDS} for item in items
            if isinstance(item, dict) and item.get("kind") == "advisor-resolved"]


def review_summary(workspace, session_id, seconds):
    """(summary, path) of one controller's review: ``{state: none}`` when the round has none yet,
    ``{state: ok, path, count, asked_open, stamp, delegated}`` when it has one (``delegated``: the
    cards ``delegated_cards`` keeps), ``{state: error, reason}``
    when it could not be read. ``stamp`` changes whenever the review's content does,
    also when a question of the grant is asked or answered. ``asked_open``: those not answered."""
    seconds = min(LEDGER_READ_SECONDS, seconds)
    if seconds <= 0:
        return {"state": "error", "reason": _TIME_UP}, None
    result = unattended_tool(["review", f"--workspace={workspace}",
                              f"--session-id={session_id}"], timeout=seconds)
    if result.get("status") != "ok":
        return {"state": "error", "reason": result.get("reason") or "lat-unattended review show"}, None
    path = result.get("path")
    view = result.get("view") if isinstance(result.get("view"), dict) else {}
    if not path:
        return {"state": "none"}, None
    items = view.get("items") if isinstance(view.get("items"), list) else []
    digest = result.get("body_sha")
    asked = view.get("asked") if isinstance(view.get("asked"), list) else []
    # 13 hex digits fit a JavaScript number exactly.
    stamp = int(digest[:13], 16) if isinstance(digest, str) and len(digest) >= 13 else 0
    asked_open = sum(1 for question in asked
                     if isinstance(question, dict) and question.get("state") == "open")
    return {"state": "ok", "path": path, "count": len(items),
            "asked_open": asked_open, "stamp": stamp, "delegated": delegated_cards(view),
            "round_delegated": round_delegated_cards(view), "settlements": settlement_cards(view)}, path


def board_review(workspace, session_id, seconds=LEDGERS_SECONDS):
    """One controller's whole review as ``lat-unattended review show --json`` prints it: ``path``
    (null before the first item) and the ``view`` with every item."""
    if not _SESSION_ID.fullmatch(session_id):
        return {"session_id": session_id, "status": "error", "reason": f"不是 session ID：{session_id}"}
    result = unattended_tool(["review", f"--workspace={workspace}",
                              f"--session-id={session_id}"], timeout=seconds)
    return {**result, "session_id": session_id}


def board_ledger(workspace, session_id, *, deadline=None):
    """One controller's work ledger, as ``lat-ledger show --json`` prints it.

    ``status`` is ``ok`` with ``ledger``, ``none`` when there is no session record,
    or ``error`` with the ``reason`` the record or the ledger could not be read.
    ``ledger_path`` is there whenever the record names one, so the board can watch it, and
    ``files`` are those the entry was read from.
    """
    if deadline is not None and time.monotonic() >= deadline:
        return {"session_id": session_id, "status": "error", "reason": _TIME_UP}
    if not _SESSION_ID.fullmatch(session_id):
        return {"session_id": session_id, "status": "error", "reason": f"不是 session ID：{session_id}"}
    try:
        record = session_record(workspace, session_id)
    except (OSError, ValueError) as error:
        return {"session_id": session_id, "status": "error", "reason": f"讀不到 session 紀錄：{error}"}
    if record is None:
        return {"session_id": session_id, "status": "none"}
    path = record["ledger_path"]
    return {"session_id": session_id, "ledger_path": path, "files": [record["state_path"], *_ledger_files(path)],
            **_show_ledger(path, deadline)}


def _ledger_files(path):
    """The snapshot a write renews, the journal the rows are read from and what vouches for it."""
    return [str(path), *(str(Path(path).with_suffix(suffix)) for suffix in (".jsonl", ".tip", ".recovery"))]


def _show_ledger(path, deadline):
    """Never fall back to unsigned snapshots on a failed check."""
    left = LEDGER_READ_SECONDS if deadline is None else min(LEDGER_READ_SECONDS, deadline - time.monotonic())
    if left <= 0:
        return {"status": "error", "reason": _TIME_UP}
    try:
        output = run_cli([sys.executable, str(LEDGER_TOOL), str(path)],
                         timeout=left, failure="lat-ledger show")
        return {"status": "ok", "ledger": json.loads(output)}
    except ValueError as error:
        # run_cli names the interpreter and the script path; a timeout says what it means instead.
        reason = (f"lat-ledger show 逾時（{left:.0f} 秒內沒讀完，可能正在寫入），下次重讀再試"
                  if "timed out" in str(error) else str(error))
        return {"status": "error", "reason": reason}


def board_ledger_rounds(workspace, session_id, known=(), seconds=LEDGERS_SECONDS):
    """A controller's rounds as its session record lists them: this round's number and start, and
    each earlier round (newest first) with its number, start, end and ledger path.

    Each earlier round's ledger is read with ``lat-ledger show --json`` side by side, except those
    in ``known`` (the board keeps those it read already): ``status`` ok with ``ledger``, error with
    ``reason``, or ``known`` unread. A round without a ledger is left out. Read-only.
    """
    if not _SESSION_ID.fullmatch(session_id):
        return {"session_id": session_id, "status": "error", "reason": f"不是 session ID：{session_id}"}
    try:
        record = session_record(workspace, session_id) or {}
    except (OSError, ValueError) as error:
        return {"session_id": session_id, "status": "error", "reason": f"讀不到 session 紀錄：{error}"}
    history = record.get("history")
    history = [entry for entry in history if isinstance(entry, dict)] if isinstance(history, list) else []
    current = record.get("ledger_path") or None
    earlier = [{"round": number, "ledger_path": str(entry["ledger_path"]), "files": _ledger_files(entry["ledger_path"]),
                "started_at": entry.get("started_at_utc"), "ended_at": entry.get("ended_at_utc")}
               for number, entry in enumerate(history, start=1)
               if isinstance(entry.get("ledger_path"), str) and entry["ledger_path"]
               and entry["ledger_path"] != current]
    earlier.reverse()
    known = {str(path) for path in known}
    unread = [entry for entry in earlier if entry["ledger_path"] not in known]
    reads = _side_by_side([(entry["ledger_path"], None) for entry in unread],
                          lambda path, _, *, deadline: _show_ledger(path, deadline), seconds)
    shown = {entry["ledger_path"]: read or {"status": "error", "reason": _TIME_UP}
             for entry, read in zip(unread, reads)}
    return {"session_id": session_id, "status": "ok",
            "current": {"round": len(history) + 1, "started_at": record.get("started_at_utc")},
            "earlier": [{**entry, **shown.get(entry["ledger_path"], {"status": "known"})} for entry in earlier]}


def _board_answer(section, selections, text, note):
    """Build the panel's ``QuestionAnswer`` for a board reply, or raise ``ValueError``."""
    parsed = parse_question_options(section)
    has_text = bool(text.strip())
    if parsed.kind is None:
        if selections or not has_text:
            raise ValueError("a text question takes text and no selection")
        return QuestionAnswer("text", (), text, note)
    if len(set(selections)) != len(selections) or not all(
        1 <= number <= len(parsed.options) for number in selections
    ):
        raise ValueError(
            f"selections must be distinct option numbers from 1 to {len(parsed.options)}"
        )
    options = [parsed.options[number - 1] for number in selections]
    if parsed.kind == "multi":
        if not options and not has_text:
            raise ValueError("a multi-select question takes a selection or other text")
        return QuestionAnswer(
            "multi",
            tuple(_answer_label(option.label) for option in options),
            text if has_text else "",
            note,
        )
    if has_text and not options:
        return QuestionAnswer("other", (), text, note)
    if has_text or len(options) != 1:
        raise ValueError("a single-select question takes one selection or other text")
    return QuestionAnswer(
        "single", (f"{options[0].key}. {_answer_label(options[0].label)}",), "", note
    )


def answer_question(
    questions_path, question_id, revision, expected_section_sha256,
    *, selections=(), text="", note="", via=None, request_id=None,
    expected_class=None, owner_consent=False, config_dir=None,
):
    """Write and submit one answer exactly as the Herdr panel would.

    ``selections`` are 1-based option numbers in the order chosen; ``text`` is
    the whole answer of a text question and the 其他 text of the others. An answer
    a service sent through the board names it in ``via`` with its ``request_id``
    (``answer_via``), which its decision record keeps. Returns
    ``submitted``, or refuses without writing as ``question_changed`` (stale
    revision or section hash), ``not_pending`` (already submitted or recorded)
    or ``invalid_answer`` (does not fit the question kind).

    ``expected_class`` is the ``consent_class`` the caller was shown; a source of
    ``CLASS_CHECKED_SOURCES`` must give it. The class is read again here, with the revision,
    right before the write: another class now is ``question_changed``, and one other than
    ``ordinary`` without ``owner_consent`` is ``consent_required``; nothing is written. Every
    refusal of such a caller adds ``consent_class``: the class of the question's revision as it
    is now, or None when the question is no longer in the file. The class and the consent mark go into the
    journal entry with the source.
    """
    questions_path = Path(questions_path)
    sent_by = answer_via(via, request_id)
    if expected_class is None and via in CLASS_CHECKED_SOURCES:
        raise ValueError(f"an answer sent by {via} must say the consent class it was shown")
    if expected_class is not None and expected_class not in CONSENT_CLASSES:
        raise ValueError(f"unknown consent class: {expected_class}")

    def decisions():
        try:
            return _bound_decisions_path(questions_path, config_dir=config_dir)
        except ValueError:
            return None

    def refused(status, reason, current=None):
        """A refusal. A caller that gave a class also learns the class of the question as it
        is now (``current``: its revision), or None when it is no longer in the file."""
        result = {"status": status, "id": question_id, "reason": reason}
        if expected_class is not None:
            result["consent_class"] = (
                None if current is None else consent_class(decisions(), question_id, current))
        return result

    with _path_lock(questions_path):
        document = _read_text_exact(questions_path)
        # The submit step rejects any duplicate ID; find it before the draft is written.
        matches = [
            item for item in _unique_sections(document) if item["id"] == question_id
        ]
        if not matches:
            return refused("question_changed", "question is no longer in the file")
        section = matches[0]
        current = section["revision"]
        if current != revision:
            return refused("question_changed", f"question is now at revision {current}", current)
        if section["status_label"] != "待答" or section["checked"]:
            return refused("not_pending", "question is already submitted or recorded", current)
        if _section_sha256(section) != expected_section_sha256:
            return refused("question_changed", "question changed since it was loaded", current)
        if section["answer_start"] is None:
            raise ValueError(f"question has no writable answer area: {question_id}")
        if expected_class is not None:
            actual = consent_class(decisions(), question_id, revision)
            if actual != expected_class:
                return refused("question_changed", f"question is now classed {actual}", current)
            if actual != "ordinary" and not owner_consent:
                return refused("consent_required",
                               f"a question classed {actual} takes the owner's consent", current)
            sent_by = {**sent_by, "consent_class": actual, "owner_consent": bool(owner_consent)}
        try:
            answer = _board_answer(section, tuple(selections), text, note)
            start = section["start"] + section["answer_start"]
            end = section["start"] + section["answer_end"]
            draft = document[:start] + render_answer_area(answer) + document[end:]
            if parse_question_answer(_question_section(draft, question_id)) is None:
                raise ValueError("answer would be read back as empty")
        except ValueError as error:
            return refused("invalid_answer", str(error), current)
        saved = _write_question_answer_locked(
            questions_path, question_id, revision, expected_section_sha256, answer
        )
        submitted = _submit_question_answers_locked(
            questions_path, {question_id: (revision, saved["section_sha256"])}, via=sent_by
        )
        return {
            "status": "submitted",
            "id": question_id,
            "revision": revision,
            "section_sha256": submitted["section_sha256"][question_id],
        }


def notify_controller(questions_path, *, config_dir=None, state_dir=None):
    """Send the pending notification of one questions file to its bound controller.

    Returns ``delivered``, ``no_pending``, or ``failed`` with a ``reason``; a
    failed notification stays pending. A submitted answer that no delivered
    notification covers is notified even when no pending notification was
    stored for it; that one is owed only until the answer is recorded or the
    question is asked again, so nothing is stored for it here either.
    """
    pending = notification_is_pending(questions_path, state_dir=state_dir)
    if not pending and not _undelivered_answers(questions_path, state_dir=state_dir):
        return {"status": "no_pending"}
    questions_key = _question_key(questions_path)
    binding = next(
        (
            binding for binding in list_bindings(config_dir=config_dir)
            if _question_key(binding["questions_path"]) == questions_key
        ),
        None,
    )
    if binding is None:
        return {"status": "failed", "reason": "no LAT controller is bound to this questions file"}
    send = send_pending_notification if pending else _send_notification
    ok, reason = send(questions_path, binding, state_dir=state_dir)
    if not ok:
        return {"status": "failed", "reason": reason}
    return {"status": "delivered" if reason == "delivered" else "no_pending"}


def answer_and_notify(
    questions_path, question_id, revision, expected_section_sha256,
    *, selections=(), text="", note="", via=None, request_id=None, config_dir=None,
    state_dir=None, expected_class=None, owner_consent=False,
):
    """Answer, record and notify one question, as a panel submit does.

    ``recorded`` tells whether ``record_submitted_answers`` recorded the answer;
    when it did not, the answer stays submitted and ``record_reason`` says why.
    A notification that fails leaves ``notified`` false with a ``reason`` and
    stays pending for ``notify_controller``.
    """
    result = answer_question(
        questions_path, question_id, revision, expected_section_sha256,
        selections=selections, text=text, note=note, via=via, request_id=request_id,
        expected_class=expected_class, owner_consent=owner_consent, config_dir=config_dir,
    )
    if result["status"] != "submitted":
        return result
    [outcome] = record_submitted_answers(questions_path, [question_id], config_dir=config_dir)
    result["recorded"] = outcome["recorded"]
    if not outcome["recorded"]:
        result["record_reason"] = outcome["reason"]
    try:
        mark_notification_pending(questions_path, state_dir=state_dir)
        notice = notify_controller(questions_path, config_dir=config_dir, state_dir=state_dir)
    except (OSError, ValueError) as error:
        notice = {"status": "failed", "reason": str(error)}
    result["notified"] = notice["status"] != "failed"
    if not result["notified"]:
        result["reason"] = notice["reason"]
    return result


def board_find_answer(request_id, *, via=None, config_dir=None):
    """The answer the bound controllers' decision records keep under ``request_id``; with
    ``via`` (a service of ``ANSWER_SOURCES``) only one that service sent, since two services may
    give the same ID.

    ``found`` adds the record's ``id``, ``revision``, ``answer``, ``note`` and ``source``, and the
    controller's ``session_id`` and ``hcom_name``; ``not_found`` when no record keeps it. A
    controller whose decisions directory or records cannot be read is named in ``unreadable``
    (``<hcom name>`` or ``<hcom name>:<record>``), so a miss there is not taken as proof the
    answer was never recorded.
    """
    unreadable = []
    seen = set()
    for binding in controller_bindings(config_dir=config_dir, include_inactive=True):
        try:
            decisions = _binding_decisions_path(binding)
        except (KeyError, TypeError, ValueError, OSError):
            unreadable.append(binding.get("hcom_name", ""))
            continue
        if decisions in seen:
            continue
        seen.add(decisions)
        found, missed = find_request_answer(decisions, request_id, source=ANSWER_SOURCES.get(via))
        name = binding.get("hcom_name", "")
        unreadable += [name if record == "*" else f"{name}:{record}" for record in missed]
        if found:
            return {"status": "found", **found, "session_id": binding.get("session_id"),
                    "hcom_name": binding.get("hcom_name")}
    return {"status": "not_found", "unreadable": unreadable}
