#!/usr/bin/env python3
"""Stdlib core and controller CLI for the LAT question panel.

Public API used by the Textual panel and LAT controller:

* ``locked_replace`` performs a conditional atomic UTF-8 replacement. Pass a
  journal path for a panel save, or call ``save_panel_edit`` to use
  the ``panel-journal.jsonl`` at the ``.lat`` root (``panel_journal_path``).
* ``parse_questions``, ``upsert_question``, and ``set_question_status`` model
  and update natural-language question sections without touching other sections.
* V2 selector UI flow: ``parse_question_options``, ``question_context``,
  ``question_details``, ``question_recommendation``, ``question_plain_text``
  (what the turn-end hook shows after a DECIDE), and
  ``parse_question_answer`` read one ``parse_questions`` result;
  ``question_section_sha256`` captures its guarded-write identity;
  ``write_question_answer`` saves (or, with ``None``, clears) a draft while
  the question is unchecked;
  ``submit_question_answers`` checks several answered drafts in one write; and
  ``mark_submit_notification_pending`` applies the submit-only notification
  policy. ``render_answer_area`` emits the canonical hand-editable Markdown
  and raises ``AnswerFormatError`` for text that would forge file structure.
  Write results are ``saved``, ``read_only``, or ``question_changed``; batch
  results are ``submitted`` or ``question_changed``. V2-T2 should replace its
  loaded identity with the hash returned by each successful draft save.
  ``QuestionAnswer`` kinds are ``single`` (one keyed selection), ``multi``
  (ordered label selections plus optional ``other``), ``other`` (the explicit
  choice on a single-select question), and ``text`` (an input-only question).
  Batch submit receives ``{question_id: (revision, section_sha256)}``; pass its
  successful result to ``mark_submit_notification_pending``, which first runs
  ``record_submitted_answers``: each answer that passes the provenance check is
  appended to its decision record (status ``answered``) and marked recorded.
* ``question_provenance`` checks one snapshot section against the latest panel
  journal entry that changed that question.
* ``bind_controller``, ``unbind_controller``, and the binding lookup helpers
  manage per-controller routing inside a Herdr workspace.
* ``mark_notification_pending``, ``notification_is_pending``,
  ``send_pending_notification``, and ``clear_pending_notification`` provide the
  persisted notification lifecycle. ``send_pending_notification`` returns an
  ``(ok, reason)`` pair and clears state only after target delivery; it also
  notes which submitted answers that delivery covered.
* ``board_controllers``, ``board_questions``, ``board_answered``,
  ``answer_and_notify``, and ``notify_controller`` back the ``board``
  commands: the LAT board reads and answers question files only through them.
  ``answer_question`` is the write half of ``answer_and_notify``. An answer a
  service sent through the board (``--via``, ``--request-id``) is recorded with
  that source and request ID, which ``board_find_answer`` looks it up by.
  ``board_transcript`` reads one page of a controller's conversation from the
  Claude or Codex session record that ``transcript_path`` finds, with the
  model and effort of the latest turn (``current_settings``).
  ``board_launch_args`` reads the arguments hcom stored for an agent's launch,
  read-only from hcom's own database; ``board_tracked_pid`` whether hcom has a
  PID for it, from the same table, without printing the PID. ``board_ledger`` reads a controller's
  work ledger through ``lat-ledger show --json``, from the path in its session
  record; ``board_ledger_rounds`` its earlier rounds' ledgers, from the record's
  history. ``prune_reports`` deletes the named
  controller report files whose newest record is past the board's retention,
  under the same lock the turn-end hook appends with.

Controller CLI (run from the project root unless ``--questions`` is supplied). Where
``--questions`` or ``--decisions`` is optional, an omitted one comes from the client session's
LAT record; ``ask`` reads the section from standard input without ``--file``::

  question upsert --questions PATH --decisions DIR --id ID --file section.md \
      [--visual [LETTER|][LABEL|]URL]...
  question ask [--questions PATH] [--decisions DIR] [--id ID] [--file section.md] \
      [--advisor TEXT] [--help-question] [--session-id ID] [--question TEXT] \
      [--authority-gap TEXT] [--blocked-work TEXT] [--exempt-basis TEXT] [--tried TEXT] \
      [--visual [LETTER|][LABEL|]URL]...
  question advise [--questions PATH] [--decisions DIR] [--id ID] [--file section.md] \
      --authority-gap TEXT --blocked-work TEXT [--help-question --tried TEXT] \
      [--session-id ID] [--question TEXT]
  question approve [--decisions DIR] --id ID --scope TEXT
  question record-chat [--questions PATH] [--decisions DIR] --id ID --text TEXT \
      --source TEXT
  question section-hash --questions PATH --id ID
  question provenance --questions SNAPSHOT --source-questions PATH --id ID \
      --journal panel-journal.jsonl
  question set-status --questions PATH --id ID --revision N --status recorded \
      --expected-section-sha256 HASH
  question cleanup [--questions PATH] [--decisions DIR]
  question archive-recorded --questions PATH --older-than 300
  question check-pending [--questions PATH] [--decisions DIR] [--session-id ID]
  question resolve-help [--questions PATH] [--decisions DIR] --id ID \
      --evidence TEXT --location TEXT
  question withdraw [--questions PATH] [--decisions DIR] --id ID \
      --reason TEXT --source TEXT
  bind --hcom-name NAME --client CLIENT --session-id ID --workspace ROOT \
       [--herdr-workspace ID] [--herdr-tab ID] [--herdr-pane ID]
  unbind --session-id ID
  resolve (--session-id ID | [--herdr-workspace ID])
  board list
  board questions --questions PATH
  board answered [--questions PATH]... [--workspace ROOT --hcom-name NAME]...
  board answer --questions PATH --id ID --revision N \
      --expected-section-sha256 HASH [--select N]... [--text TEXT] [--note TEXT]
  board notify --questions PATH
  board transcript --client (claude|codex) --session-id ID [--before SEQ]
  board provider --client (claude|codex) --session-id ID
  board launch-args --session-id ID
  board tracked-pid --session-id ID --name NAME [--name NAME]...
  board ledger [--workspace ROOT --session-id ID]... [--seconds N]
  board ledger-rounds --workspace ROOT --session-id ID [--known PATH]... [--seconds N]
  board prune-reports --reports-dir DIR --now TIME --session-id ID...
  board preauth-read [--workspace ROOT]
  board preauth-write --layer (global|project) [--workspace ROOT] --expected-sha256 HEX --changes JSON
  board unattended [--workspace ROOT --session-id ID]... [--seconds N]
  board review --workspace ROOT --session-id ID [--seconds N]
  board unattended-settings [--project ROOT]... [--seconds N]
  board unattended-settings-write --layer (global|project) [--project ROOT] \
      --expected-sha256 HEX --changes JSON [--seconds N]
  board unattended-grant --workspace ROOT --session-id ID [--seconds N] -- \
      (create|update|close) ARGS...

All commands are prefixed with ``uv run --no-project python lat_panel.py``.
Binding data uses ``HERDR_PLUGIN_CONFIG_DIR``, then
``herdr plugin config-dir lat.panel``, then the XDG config fallback. Pending
state uses ``HERDR_PLUGIN_STATE_DIR`` or the XDG state fallback. ``board``
commands print one JSON object, including on failure; only a usage error
prints argparse's message on stderr and exits 2.
"""

from datetime import datetime
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import sys
import argparse
from contextlib import redirect_stdout
from io import StringIO

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lat_decision_status import (advisor_error, exempt_basis_category, read_advisor_words,
                                 read_decision_action, read_decision_kind, read_decision_session,
                                 read_decision_status, read_exempt_basis, read_tried)
from _lat_common import plugin_directory, run_cli, write_text_atomic as _replace_locked
sys.path.insert(0, str(Path(__file__).resolve().parent))
import questions
from demo_visuals import check_demo_visuals
from questions import (
    add_visual_links,
    approve_answer,
    ANSWER_SOURCES,
    ANSWERED_STATUS,
    AnswerFormatError,
    QuestionAnswer,
    QuestionOption,
    QuestionOptions,
    REPORT_RETENTION,
    _ANSWER_MARKER,
    _ARCHIVE_HEADER,
    _DETAILS_END,
    _DETAILS_MARKER,
    _DETAILS_START,
    _DONE_OPTION,
    _EMPHASIS,
    _EMPTY_ANSWER_AREA,
    _FENCE_OPEN,
    _HEADING_MARK,
    _INLINE_CODE,
    _LINK,
    _MULTI_OPTION,
    _NOTE_LINE,
    _OptionBlock,
    _RECOMMENDATION,
    _RECOMMENDED,
    _REPORT_TAGS,
    _REPORT_TEXT_FIELDS,
    _SECTION_HEADER,
    _SINGLE_OPTION,
    _SUBMIT_MARKER,
    _answer_label,
    _answer_text_and_note,
    _append_archive,
    _append_journal,
    _archive_match,
    _archive_path,
    _archive_text,
    _check_details_markers,
    _check_help_question,
    _cleanup_locked,
    _code_span,
    _decision_state,
    _decision_withdrawn,
    _full_section_sha256,
    _indented,
    _iso_time,
    _journal_entry_matches_questions,
    _normalize_newlines,
    _option_blocks,
    _option_items,
    _option_letters,
    _path_lock,
    _plain_inline,
    _question_changes,
    _question_display_parts,
    _question_input,
    _question_key,
    _question_section,
    _question_still_matches,
    _read_text_exact,
    _record_answer_locked,
    _recorded_hashes,
    _render_section,
    _report_expired,
    _report_time,
    _restore_decision,
    _section_sha256,
    _section_text,
    _sections,
    _set_recorded_locked,
    _split_details,
    _submit_question_answers_locked,
    _write_decision_answer,
    _write_question_answer_locked,
    archive_recorded_questions,
    check_done_option,
    cleanup_questions,
    decision_revision,
    locked_replace,
    malformed_submission_ids,
    parse_question_answer,
    parse_question_options,
    panel_journal_path,
    parse_questions,
    pending_question_gaps,
    plain_markdown,
    prune_reports,
    question_context,
    question_details,
    question_plain_text,
    question_provenance,
    question_recommendation,
    question_section_sha256,
    question_visuals,
    record_chat_answer,
    remove_empty_questions,
    render_answer_area,
    resolve_help,
    save_panel_edit,
    set_decision_preauth,
    set_question_status,
    submit_question_answers,
    sync_decision_record,
    new_decision_record,
    published_elsewhere,
    QUESTION_ID,
    decided_elsewhere,
    upsert_question,
    upsert_question_written,
    withdraw_question,
    write_question_answer,
)
import bindings
from bindings import (
    LegacyBindingsError,
    STATUS_SOURCE,
    _UNCONDITIONAL_CLEAR,
    _binding_decisions_path,
    _bindings_path,
    _bound_decisions_path,
    _delivered_hashes,
    _delivered_path,
    _delivered_targets,
    _hcom_receipt_names,
    _notification_message,
    _notification_path,
    _owed_answers,
    _read_bindings,
    _read_delivered,
    _read_pending,
    _record_delivered,
    _report_display,
    _run_herdr,
    _safe_controller_name,
    _send_notification,
    _show_notification,
    _submitted_after,
    _submitted_answers,
    _undelivered_answers,
    _write_bindings,
    _write_delivered,
    _write_pending,
    bind_controller,
    clear_pending_notification,
    clear_status_display,
    controller_questions_path,
    legacy_questions_path,
    list_bindings,
    mark_notification_pending,
    mark_submit_notification_pending,
    new_questions_path,
    notification_is_pending,
    panel_enabled,
    record_submitted_answers,
    refresh_status_display,
    resolve_binding,
    resolve_session_binding,
    send_pending_notification,
    status_text,
    unbind_controller,
    waiting_count,
)
import transcript
from transcript import (
    TRANSCRIPT_PAGE_TEXTS,
    _CLAUDE_TOOLS,
    _CLIENT_WRAPPER,
    _COMMAND_WRAPPER,
    _HCOM_DELIVERY,
    _INJECTED_INPUT,
    _PROGRAM,
    _RecordError,
    _SAFE_ASSIGNMENT,
    _SAFE_COMMAND,
    _SESSION_ID,
    _SHELLS,
    _SUMMARY_LIMIT,
    _SubAgentThread,
    _amount,
    _claude_current,
    _claude_human_text,
    _claude_items,
    _claude_permission,
    _claude_tool,
    _claude_user_text,
    _codex_command,
    _codex_current,
    _codex_item,
    _codex_items,
    _codex_permission,
    _codex_text,
    _codex_usage,
    _command_summary,
    _each_record,
    _injected,
    _notice,
    _one_line,
    _read_records,
    _shown_path,
    _text_field,
    _tool,
    _transcript_root,
    _unknown_args,
    board_launch_args,
    board_provider,
    board_tracked_pid,
    board_transcript,
    current_settings,
    transcript_path,
)
import board
from board import (
    LEDGERS_SECONDS,
    _answered_entry,
    _answered_questions,
    _asked_times,
    _board_answer,
    _board_question,
    _notification_owed,
    _unique_sections,
    answer_and_notify,
    answer_question,
    board_answered,
    board_controllers,
    board_find_answer,
    board_ledger,
    board_ledger_rounds,
    board_ledgers,
    board_questions,
    board_review,
    board_unattended,
    notify_controller,
    unattended_tool,
)
import subprocess

# The tool's time when the board gives none; the board passes one inside its own time for the helper.
UNATTENDED_WRITE_SECONDS = 12


def _run_board(args):
    try:
        if args.board_command == "list":
            result, code = {"controllers": board_controllers()}, 0
        elif args.board_command == "ask":
            _session_paths(args)
            with redirect_stdout(StringIO()) as output:
                code = _ask(args)
            result = ({"status": "error", "reason": output.getvalue().strip() or "提問失敗"}
                      if code else {"status": "ok", "id": args.id, "revision": decision_revision(
                          args.decisions / f"{args.id}.md")})
        elif args.board_command == "questions":
            result, code = {"questions": board_questions(args.questions)}, 0
        elif args.board_command == "answered":
            if len(args.workspace) != len(args.hcom_name):
                raise ValueError("each --workspace needs one --hcom-name")
            result = {"files": board_answered(
                args.questions, list(zip(args.workspace, args.hcom_name))
            )}
            code = 0
        elif args.board_command == "answer":
            result = answer_and_notify(
                args.questions, args.id, args.revision, args.expected_section_sha256,
                selections=args.select, text=args.text, note=args.note,
                via=args.via, request_id=args.request_id,
            )
            code = 0 if result["status"] == "submitted" else 1
        elif args.board_command == "find-answer":
            result, code = board_find_answer(args.request_id), 0
        elif args.board_command == "transcript":
            try:
                result = board_transcript(args.client, args.session_id, before=args.before)
                code = 0
            except FileNotFoundError as error:
                result, code = {"status": "not_found", "reason": str(error)}, 1
        elif args.board_command == "provider":
            try:
                result = board_provider(args.client, args.session_id)
                code = 0
            except FileNotFoundError as error:
                result, code = {"status": "not_found", "reason": str(error)}, 1
        elif args.board_command == "launch-args":
            result = board_launch_args(args.session_id)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "tracked-pid":
            result = board_tracked_pid(args.session_id, args.name)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "ledger":
            if len(args.workspace) != len(args.session_id):
                raise ValueError("each --workspace needs one --session-id")
            result = {"ledgers": board_ledgers(list(zip(args.workspace, args.session_id)), args.seconds)}
            code = 0
        elif args.board_command == "ledger-rounds":
            result = board_ledger_rounds(args.workspace, args.session_id, args.known, args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "prune-reports":
            now = datetime.fromisoformat(args.now)
            if now.tzinfo is None:
                raise ValueError("--now must include a time zone")
            deleted, failed = prune_reports(args.reports_dir, now, args.session_id)
            result, code = {"status": "ok", "deleted": deleted, "failed": failed}, 0
        elif args.board_command == "preauth-read":
            result, code = _lat_preauth().board_settings(args.workspace), 0
        elif args.board_command == "unattended":
            if len(args.workspace) != len(args.session_id):
                raise ValueError("each --workspace needs one --session-id")
            result = {"unattended": board_unattended(list(zip(args.workspace, args.session_id)), args.seconds)}
            code = 0
        elif args.board_command == "review":
            result = board_review(args.workspace, args.session_id, args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "unattended-settings":
            result = unattended_tool(["settings", *(f"--project={root}" for root in args.project)],
                                     timeout=args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "unattended-settings-write":
            result = unattended_tool([
                "settings-write", f"--layer={args.layer}",
                *([f"--project={args.project}"] if args.project else []),
                f"--expected-sha256={args.expected_sha256}", f"--changes={args.changes}",
            ], timeout=args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "unattended-grant":
            # argparse keeps the `--` before the tool's own arguments on some Python versions.
            operation, *rest = (args.rest[1:] if args.rest[:1] == ["--"] else args.rest) or [""]
            if operation not in ("create", "update", "close"):
                raise ValueError("unattended-grant takes create, update or close")
            result = unattended_tool([operation, f"--workspace={args.workspace}",
                                      f"--session-id={args.session_id}", *rest],
                                     timeout=args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "preauth-write":
            result = _lat_preauth().board_write(
                args.layer, args.workspace, args.expected_sha256, json.loads(args.changes),
            )
            code = 0 if result["status"] == "ok" else 1
        else:
            result = notify_controller(args.questions)
            code = 1 if result["status"] == "failed" else 0
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        result, code = {"status": "error", "reason": str(error)}, 1
    print(json.dumps(result, ensure_ascii=False))
    return code


HELP_QUESTION_NOTE = (
    "A help question (--help-question, or `- kind: help` in the record) needs a\n"
    "single-choice option for done, written as:\n"
    "  - A. 已完成\n"
    "It also needs a `- tried:` line saying what was already tried and the result\n"
    "(--tried on a new record), or why only the user's account or device has the answer."
)


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    question = commands.add_parser("question")
    question_commands = question.add_subparsers(dest="question_command", required=True)
    upsert = question_commands.add_parser(
        "upsert", epilog=HELP_QUESTION_NOTE, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    upsert.add_argument("--questions", required=True, type=Path)
    upsert.add_argument("--decisions", required=True, type=Path)
    upsert.add_argument("--id", required=True)
    upsert.add_argument("--file", required=True, type=Path)
    upsert.add_argument("--visual", action="append", default=[], metavar="[LETTER|][LABEL|]URL")
    ask = question_commands.add_parser(
        "ask", epilog=HELP_QUESTION_NOTE, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ask.add_argument("--questions", type=Path)
    ask.add_argument("--decisions", type=Path)
    ask.add_argument("--id", help="omit for a new question: the next unused D<N> is assigned")
    ask.add_argument("--file", type=Path)
    ask.add_argument("--help-question", action="store_true")
    ask.add_argument("--visual", action="append", default=[], metavar="[LETTER|][LABEL|]URL")
    for field in ASK_RECORD_FIELDS:
        ask.add_argument(field)
    advise = question_commands.add_parser(
        "advise", description="Create the `advising` record for an advisor consultation. "
        "Numbers are shared with `question ask`; an existing record is never overwritten.")
    advise.add_argument("--questions", type=Path)
    advise.add_argument("--decisions", type=Path)
    advise.add_argument("--id", help="omit for a new record: the next unused D<N> is assigned; "
                        "an existing record of this ID is refused")
    advise.add_argument("--file", type=Path)
    advise.add_argument("--help-question", action="store_true")
    advise.add_argument("--authority-gap", required=True)
    advise.add_argument("--blocked-work", required=True)
    for field in ("--session-id", "--question", "--tried"):
        advise.add_argument(field)
    approve = question_commands.add_parser("approve")
    approve.add_argument("--decisions", type=Path)
    approve.add_argument("--id", required=True)
    approve.add_argument("--scope", required=True)
    record_chat = question_commands.add_parser("record-chat")
    record_chat.add_argument("--questions", type=Path)
    record_chat.add_argument("--decisions", type=Path)
    record_chat.add_argument("--id", required=True)
    record_chat.add_argument("--text", required=True)
    record_chat.add_argument("--source", required=True)
    provenance = question_commands.add_parser("provenance")
    provenance.add_argument("--questions", required=True, type=Path)
    provenance.add_argument("--source-questions", type=Path)
    provenance.add_argument("--journal", required=True, type=Path)
    provenance.add_argument("--id", required=True)
    section_hash = question_commands.add_parser("section-hash")
    section_hash.add_argument("--questions", required=True, type=Path)
    section_hash.add_argument("--id", required=True)
    set_status = question_commands.add_parser("set-status")
    set_status.add_argument("--questions", required=True, type=Path)
    set_status.add_argument("--id", required=True)
    set_status.add_argument("--revision", required=True, type=int)
    set_status.add_argument(
        "--status", required=True, choices=("recorded",)
    )
    set_status.add_argument("--expected-section-sha256", required=True)
    archive_recorded = question_commands.add_parser("archive-recorded")
    archive_recorded.add_argument(
        "--questions", required=True, type=Path
    )
    archive_recorded.add_argument("--older-than", type=float, default=300)
    cleanup = question_commands.add_parser("cleanup")
    cleanup.add_argument("--questions", type=Path)
    cleanup.add_argument("--decisions", type=Path)
    resolve_help_parser = question_commands.add_parser("resolve-help")
    resolve_help_parser.add_argument("--questions", type=Path)
    resolve_help_parser.add_argument("--decisions", type=Path)
    resolve_help_parser.add_argument("--id", required=True)
    resolve_help_parser.add_argument("--evidence", required=True)
    resolve_help_parser.add_argument("--location", required=True)
    withdraw = question_commands.add_parser("withdraw")
    withdraw.add_argument("--questions", type=Path)
    withdraw.add_argument("--decisions", type=Path)
    withdraw.add_argument("--id", required=True)
    withdraw.add_argument("--reason", required=True)
    withdraw.add_argument("--source", required=True)
    check_pending = question_commands.add_parser("check-pending")
    check_pending.add_argument("--questions", type=Path)
    check_pending.add_argument("--decisions", type=Path)
    check_pending.add_argument("--session-id")
    bind = commands.add_parser("bind")
    bind.add_argument("--hcom-name", required=True)
    bind.add_argument("--client", required=True)
    bind.add_argument("--session-id", required=True)
    bind.add_argument("--workspace", required=True, type=Path)
    bind.add_argument("--herdr-workspace", default=os.environ.get("HERDR_WORKSPACE_ID"))
    bind.add_argument("--herdr-tab", default=os.environ.get("HERDR_TAB_ID"))
    bind.add_argument("--herdr-pane", default=os.environ.get("HERDR_PANE_ID"))
    unbind = commands.add_parser("unbind")
    unbind.add_argument("--session-id", required=True)
    resolve = commands.add_parser("resolve")
    resolve.add_argument("--herdr-workspace", default=os.environ.get("HERDR_WORKSPACE_ID"))
    resolve.add_argument("--session-id")
    board = commands.add_parser("board")
    board_commands = board.add_subparsers(dest="board_command", required=True)
    board_commands.add_parser("list")
    board_commands.add_parser("ask", parents=[ask], add_help=False)
    board_questions_parser = board_commands.add_parser("questions")
    board_questions_parser.add_argument("--questions", required=True, type=Path)
    answered = board_commands.add_parser("answered")
    answered.add_argument("--questions", type=Path, action="append", default=[])
    answered.add_argument("--workspace", action="append", default=[])
    answered.add_argument("--hcom-name", action="append", default=[])
    answer = board_commands.add_parser("answer")
    answer.add_argument("--questions", required=True, type=Path)
    answer.add_argument("--id", required=True)
    answer.add_argument("--revision", required=True, type=int)
    answer.add_argument("--expected-section-sha256", required=True)
    answer.add_argument("--select", type=int, action="append", default=[])
    answer.add_argument("--text", default="")
    answer.add_argument("--note", default="")
    # An answer a service sent on the user's behalf through the board (the Morari pass).
    answer.add_argument("--via", choices=sorted(ANSWER_SOURCES))
    answer.add_argument("--request-id")
    find_answer = board_commands.add_parser("find-answer")
    find_answer.add_argument("--request-id", required=True)
    notify = board_commands.add_parser("notify")
    notify.add_argument("--questions", required=True, type=Path)
    transcript = board_commands.add_parser("transcript")
    transcript.add_argument("--client", required=True)
    transcript.add_argument("--session-id", required=True)
    transcript.add_argument("--before", type=int)
    provider = board_commands.add_parser("provider")
    provider.add_argument("--client", required=True)
    provider.add_argument("--session-id", required=True)
    launch_args = board_commands.add_parser("launch-args")
    launch_args.add_argument("--session-id", required=True)
    tracked_pid = board_commands.add_parser("tracked-pid")
    tracked_pid.add_argument("--session-id", required=True)
    tracked_pid.add_argument("--name", required=True, action="append")
    ledger = board_commands.add_parser("ledger")
    ledger.add_argument("--workspace", type=Path, action="append", default=[])
    ledger.add_argument("--session-id", action="append", default=[])
    ledger.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    ledger_rounds = board_commands.add_parser("ledger-rounds")
    ledger_rounds.add_argument("--workspace", required=True, type=Path)
    ledger_rounds.add_argument("--session-id", required=True)
    ledger_rounds.add_argument("--known", action="append", default=[])
    ledger_rounds.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    prune = board_commands.add_parser("prune-reports")
    prune.add_argument("--reports-dir", required=True, type=Path)
    prune.add_argument("--now", required=True)
    prune.add_argument("--session-id", required=True, action="append")
    preauth_read = board_commands.add_parser("preauth-read")
    preauth_read.add_argument("--workspace", type=Path)
    preauth_write = board_commands.add_parser("preauth-write")
    preauth_write.add_argument("--layer", required=True, choices=("global", "project"))
    preauth_write.add_argument("--workspace", type=Path)
    preauth_write.add_argument("--expected-sha256", required=True)
    preauth_write.add_argument("--changes", required=True)
    unattended = board_commands.add_parser("unattended")
    unattended.add_argument("--workspace", type=Path, action="append", default=[])
    unattended.add_argument("--session-id", action="append", default=[])
    unattended.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    review = board_commands.add_parser("review")
    review.add_argument("--workspace", required=True, type=Path)
    review.add_argument("--session-id", required=True)
    review.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    unattended_settings = board_commands.add_parser("unattended-settings")
    unattended_settings.add_argument("--project", type=Path, action="append", default=[])
    unattended_settings.add_argument("--seconds", type=float, default=UNATTENDED_WRITE_SECONDS)
    unattended_write = board_commands.add_parser("unattended-settings-write")
    unattended_write.add_argument("--layer", required=True, choices=("global", "project"))
    unattended_write.add_argument("--project", type=Path)
    unattended_write.add_argument("--expected-sha256", required=True)
    unattended_write.add_argument("--changes", required=True)
    unattended_write.add_argument("--seconds", type=float, default=UNATTENDED_WRITE_SECONDS)
    unattended_grant = board_commands.add_parser("unattended-grant")
    unattended_grant.add_argument("--workspace", required=True, type=Path)
    unattended_grant.add_argument("--session-id", required=True)
    unattended_grant.add_argument("--seconds", type=float, default=UNATTENDED_WRITE_SECONDS)
    unattended_grant.add_argument("rest", nargs=argparse.REMAINDER)
    return parser


def _lat_preauth():
    path = Path(__file__).resolve().parent / "lat-preauth.py"
    spec = importlib.util.spec_from_file_location("lat_preauth", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _lat_session():
    path = Path(__file__).resolve().parent / "lat-session.py"
    spec = importlib.util.spec_from_file_location("lat_session", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _duty_reminder(decisions, question_id):
    """The controller duty line for confirmation questions; any failure means no line."""
    try:
        return _lat_session().duty_reminder(decisions, question_id)
    except Exception:
        return None


def _preauth_recheck(questions, decisions, question_id):
    """``(verdict, check line, sent, action)`` for a record with ``- action:``, else None.

    The questions file's binding names the session and workspace; unbound, the client
    session environment and the current directory do. A failed recheck warns and counts
    as no recheck, so the question is still written and the user still asked.
    """
    path = Path(decisions) / f"{question_id}.md"
    if not path.is_file():
        return None
    try:
        module = _lat_session()
        target = Path(questions).resolve()
        binding = next((item for item in list_bindings()
                        if Path(item["questions_path"]).resolve() == target), None)
        if binding is not None:
            session, workspace = binding["session_id"], binding["workspace"]
        else:
            session, workspace = _client_session(), None
        return module.question_preauth(path, workspace=workspace, session_id=session,
                                       questions_paths=[questions])
    except Exception as error:  # noqa: BLE001 - asking the user stays the safe side
        print(f"lat-panel: pre-authorization recheck failed, writing the question anyway: "
              f"{error}", file=sys.stderr)
        return None


def preauthorized_questions(questions, question_ids):
    """The ids among ``question_ids`` the panel marks as pre-authorized now.

    A question is marked when its record has ``- action:``, it was already sent and a
    fresh recheck under the current settings allows it. Any failed recheck marks nothing;
    the question itself stays pending either way.
    """
    try:
        target = Path(questions).resolve()
        binding = next(item for item in list_bindings()
                       if Path(item["questions_path"]).resolve() == target)
        decisions = _binding_decisions_path(binding)
        module = _lat_session()
    except Exception:  # noqa: BLE001 - no marker is the safe side
        return set()
    marked = set()
    for question_id in question_ids:
        path = decisions / f"{question_id}.md"
        try:
            found = path.is_file() and module.question_preauth(
                path, workspace=binding["workspace"], session_id=binding["session_id"],
                questions_paths=[questions])
        except Exception:  # noqa: BLE001 - no marker is the safe side
            continue
        if found and found[0] == "allow" and found[2]:
            marked.add(question_id)
    return marked


# Fields only a new record takes; --session-id defaults from the binding or the client.
ASK_RECORD_FIELDS = ("--advisor", "--session-id", "--question", "--authority-gap",
                     "--blocked-work", "--exempt-basis", "--tried")


def _upsert(questions, decisions, question_id, text, first_revision=1, notes=None):
    """``question upsert`` with its rechecks and reminders: ``(code, revision, written)``.

    ``notes`` takes the reminders printed after ``<ID> r<N>``; standard output by default.
    """
    preauth = _preauth_recheck(questions, decisions, question_id)
    if preauth is not None and preauth[0] == "allow" and not preauth[2]:
        step = ("have the two advisors settle it, citing that line, and put the result link "
                "in your next report to the user"
                if preauth[3] == "appearance"
                else "do it with lat-preauth.py do, which logs it")
        print(f"lat-panel: refused, nothing written: {question_id} is pre-authorized under "
              f"the current settings ({preauth[1]}). Do not ask: {step}.", file=sys.stderr)
        return 1, None, False
    revision, written = upsert_question_written(
        questions, question_id, text, decisions_path=decisions, first_revision=first_revision
    )
    print(f"{question_id} r{revision}")
    if preauth is not None:
        try:
            set_decision_preauth(Path(decisions) / f"{question_id}.md", preauth[1])
        except (OSError, ValueError) as error:
            # The question is written; the line is only for reading.
            print(f"lat-panel: - preauth: line not written: {error}", file=sys.stderr)
        if preauth[0] == "allow":
            print(f"提醒：{question_id} 此題目前已預先授權，可由使用者決定撤回（{preauth[1]}）",
                  file=notes)
    reminder = _duty_reminder(decisions, question_id)
    if reminder:
        print(reminder, file=notes)
    _warn_display(refresh_status_display(questions, notify=written))
    return 0, revision, written


def _ask_session(questions):
    """The session a new record names: the questions file's binding, else the client's."""
    target = Path(questions).resolve()
    binding = next((item for item in list_bindings()
                    if Path(item["questions_path"]).resolve() == target), None)
    if binding is not None:
        return binding["session_id"]
    return _client_session()


def _client_session():
    """The client's own session ID from its environment, or None."""
    return next((os.environ[key] for key in _lat_session().SESSION_ENV.values()
                 if os.environ.get(key)), None)


def _input_section(args):
    text = sys.stdin.read() if args.file is None else args.file.read_text(encoding="utf-8")
    return add_visual_links(text, args.visual)


def _check_demo_pages(incoming):
    """Refuse a lettered demo link that opens another version; warn about one left unchecked."""
    for reason in check_demo_visuals(question_visuals(incoming)):
        print(f"lat-panel: demo link not checked, compare its version title yourself: {reason}",
              file=sys.stderr)


def _session_paths(args):
    """Fill an omitted --questions or --decisions from this client session's LAT record."""
    omitted = [name for name in ("questions", "decisions")
               if hasattr(args, name) and getattr(args, name) is None]
    if not omitted:
        return
    module = _lat_session()
    session = _client_session()
    if session is None:
        raise ValueError("no client session ID to find the LAT session record; "
                         "give --questions and --decisions")
    binding = next((item for item in list_bindings() if item.get("session_id") == session), None)
    try:
        workspace = binding["workspace"] if binding else module.workspace_root(Path.cwd())
        record = bindings.session_record(workspace, session)
        if "decisions" in omitted:
            args.decisions = Path(record["decisions_path"])
        if "questions" in omitted:
            args.questions = (Path(binding["questions_path"]) if binding else
                              controller_questions_path(record["workspace"], record["hcom_name"]))
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise ValueError(f"no LAT session record for session {session} to fill --questions "
                         f"and --decisions ({error}); give them explicitly") from error


def _check_exempt_basis(advisor_words, basis, decisions):
    """Refuse an exemption whose basis does not hold; settings that cannot be read only warn."""
    category = exempt_basis_category(advisor_words)
    if category is None:
        return
    error, warning = _lat_session().preauth_module().exempt_basis_problem(
        category, basis, decisions)
    if error:
        raise ValueError(f"exempt {category}: {error}")
    if warning:
        print(f"lat-panel: exempt {category} 無法判斷，未攔下：{warning}", file=sys.stderr)


def _unattended_grant(decisions, session):
    """``r<round> v<version>`` of the unattended grant in effect for ``session``, read through
    lat-unattended (the decisions folder's parent is the .lat folder), else None. A grant that
    cannot be read only warns: the question is still asked, without the line."""
    lat = Path(decisions).resolve().parent
    if not session or not (lat / "sessions" / f"{session}.json").is_file():
        return None
    try:
        status = _lat_session().unattended_module().snapshot(lat, session)
    except Exception as error:  # noqa: BLE001 - a broken grant read never stops a question
        print(f"lat-panel: 讀不到無人授權，題目照常寫入但沒有 `- grant:` 行：{error}",
              file=sys.stderr)
        return None
    if status.get("state") != "active":
        return None
    return f"r{status['round']} v{status['version']['version']}"


def _sync_upserted_record(path, question_id, revision, text):
    """Move an existing same-ID decision record to the revision ``question upsert`` wrote.

    Without it the panel answer is not recorded, as the record is at another revision.
    The question is already written, so a failure here only warns.
    """
    if not path.exists():
        return
    try:
        # A record with no version line never tracked the panel; leave it as it was.
        if decision_revision(path) in (None, revision):
            return
        sync_decision_record(path, revision, question_id=question_id,
                             incoming=_question_input(text))
    except (OSError, ValueError) as error:
        print(f"lat-panel: {path} not moved to r{revision}: {error}; the panel answer will "
              f"not be recorded until its version line is r{revision}", file=sys.stderr)


def _check_upsert_record(args):
    """Refuse ``question upsert`` over a decision record that ``question ask`` would not accept
    as is: one no longer pending (``ask`` reopens it), or one whose exemption basis fails."""
    path = Path(args.decisions) / f"{args.id}.md"
    if not path.exists():
        return
    status = read_decision_status(path)
    if status.error:
        raise ValueError(f"decision record status unreadable: {status.error}")
    if status.status != "pending":
        command = ["uv", "run", "--no-project", "python", str(Path(__file__).resolve()),
                   "question", "ask", "--questions", str(args.questions.resolve()),
                   "--decisions", str(args.decisions.resolve()), "--id", args.id,
                   "--file", str(args.file.resolve())]
        for visual in args.visual:
            command += ["--visual", visual]
        raise ValueError(f"{args.id} is {status.status}, not pending; nothing written. "
                         f"To ask it again, change the question and run:\n{shlex.join(command)}")
    _check_exempt_basis(read_advisor_words(path), read_exempt_basis(path), args.decisions)


def _last_number(decisions):
    """The highest ``N`` of the ``D<N>.md`` records in ``decisions``, or 0."""
    return max((int(match[1]) for entry in decisions.iterdir()
                if (match := re.fullmatch(r"D([0-9]+)\.md", entry.name))), default=0)


def _create_numbered_record(decisions, record_text):
    """Create the record for the next unused ``D<N>`` and return that ID.

    One lock for the folder keeps two callers from taking the same number; the record's own
    lock covers a caller that named that ID with ``--id``.
    """
    with _path_lock(decisions / "ask-id"):
        number = _last_number(decisions)
        while True:
            number += 1
            path = decisions / f"D{number}.md"
            with _path_lock(path):
                if not path.exists():
                    _replace_locked(path, record_text(path.stem))
                    return path.stem


def _next_free_id(decisions):
    """The ID ``question ask`` or ``advise`` without ``--id`` would take now (not reserved)."""
    return f"D{_last_number(Path(decisions)) + 1}"


def _advise(args):
    """Create the ``advising`` record of an advisor consultation; never touch an existing one."""
    text = sys.stdin.read() if args.file is None else args.file.read_text(encoding="utf-8")
    incoming = _question_input(text)
    decisions = Path(args.decisions)
    if not decisions.is_dir():
        raise ValueError(f"decisions directory does not exist: {decisions}")
    if args.id is not None and not re.fullmatch(QUESTION_ID, args.id):
        raise ValueError(f"--id {args.id!r}: use letters, digits, '.', '_' or '-', "
                         "starting with a letter or digit")
    for name in ("authority_gap", "blocked_work"):
        value = " ".join(getattr(args, name).split())
        if not value:
            raise ValueError(f"--{name.replace('_', '-')} is empty")
        setattr(args, name, value)
    tried = " ".join(args.tried.split()) if args.tried is not None else None
    if tried is not None and not args.help_question:
        raise ValueError("--tried only applies to a help question")
    if args.help_question:
        check_done_option(args.id or "(new)", incoming)
        if not tried:
            raise ValueError("a help question needs --tried: what was already tried and the "
                             "result, or why only the user's account or device has the answer")
    session = args.session_id or _ask_session(args.questions)

    def record_text(question_id):
        return new_decision_record(
            question_id, incoming, advisor=None, session_id=session, question=args.question,
            authority_gap=args.authority_gap, blocked_work=args.blocked_work,
            help_question=args.help_question, tried=tried, status="advising")

    if args.id is None:
        args.id = _create_numbered_record(decisions, record_text)
    else:
        path = decisions / f"{args.id}.md"
        with _path_lock(path):
            if path.exists():
                raise ValueError(
                    f"{path} already exists; nothing written. For a new consultation omit "
                    f"--id (the next unused number is now {_next_free_id(decisions)}); "
                    f"to change your own record, edit it or ask it with question ask --id "
                    f"{args.id}")
            _replace_locked(path, record_text(args.id))
    print(f"{args.id} r1 advising")
    return 0


def _ask(args):
    """One controller command per question: record, panel question, version, gap check."""
    text = _input_section(args)
    incoming = _question_input(text)
    # Without --id the record is new, and its number is taken when it is created.
    path = None if args.id is None else Path(args.decisions) / f"{args.id}.md"
    if not Path(args.decisions).is_dir():
        raise ValueError(f"decisions directory does not exist: {args.decisions}")
    _check_demo_pages(incoming)
    given = [field for field in ASK_RECORD_FIELDS if field != "--question"
             and getattr(args, field[2:].replace("-", "_")) is not None]
    found = read_decision_action(path) if path and path.exists() else None
    if found and found[0] in ("merge", "push") and not found[1]:
        raise ValueError(
            f"{path}: `- action: {found[0]}` names no branch, so the pre-authorization check "
            f"can never pass it; write `- action: {found[0]} <branch> [commit]`, "
            f"for example `- action: {found[0]} dev`. Nothing was changed.")
    created = path is None or not path.exists()
    if created:
        if args.advisor is None:
            raise ValueError(f"a new record needs --advisor: {path or args.decisions}")
        error = advisor_error(args.advisor, args.help_question)
        if error:
            raise ValueError(f"--advisor: {error}")
        advisor_words = args.advisor.strip().lower().split()
        if args.exempt_basis is not None:
            args.exempt_basis = args.exempt_basis.strip()
            if exempt_basis_category(advisor_words) is None:
                raise ValueError("--exempt-basis only applies to exempt prior-promise or must-ask")
        _check_exempt_basis(advisor_words, args.exempt_basis, args.decisions)
        if "needs-human" in advisor_words[:2] and not (
                (args.authority_gap or "").strip() and (args.blocked_work or "").strip()):
            raise ValueError("--advisor needs-human needs --authority-gap and --blocked-work")
        session = args.session_id or _ask_session(args.questions)
        help_question = args.help_question
        if args.tried is not None:
            # One line, so a pasted value cannot add other record fields.
            args.tried = " ".join(args.tried.split())
            if not help_question:
                raise ValueError("--tried only applies to a help question")
    else:
        if given:
            raise ValueError(
                f"{path} exists; {' '.join(given)} only apply to a new record. Nothing written. "
                f"For a new question omit --id (the next unused number is now "
                f"{_next_free_id(args.decisions)}); to revise this record drop those options")
        status = read_decision_status(path)
        if status.error:
            raise ValueError(f"decision record status unreadable: {status.error}")
        owner = decided_elsewhere(path, args.questions, _ask_session(args.questions))
        if owner:
            raise ValueError(
                f"{args.id} is {owner[1]} by another controller (session {owner[0]}); nothing "
                f"written. Ask your question as a new record: omit --id (the next unused "
                f"number is now {_next_free_id(args.decisions)})")
        _check_exempt_basis(read_advisor_words(path), read_exempt_basis(path), args.decisions)
        help_question = args.help_question or read_decision_kind(path) == "help"
        # A question already archived from the panel, or shown on another controller's panel
        # (a predecessor's), continues from the record's version; an advising record was
        # never on the panel, so its r1 is the first question.
        known = decision_revision(path) or 0
        first_revision = max(1, known + (status.status not in ("pending", "advising")
                                         or published_elsewhere(args.questions, args.id, known)))
    if help_question:
        check_done_option(args.id or "(new)", incoming)
        if not (args.tried if created else read_tried(path)):
            raise ValueError(
                f"help question {args.id} needs a `- tried:` line (--tried on a new record): "
                "what was already tried and the result, or why only the user's account "
                "or device has the answer")
    if created:
        grant = _unattended_grant(args.decisions, session)

        def record_text(question_id):
            return new_decision_record(
                question_id, incoming, advisor=args.advisor, session_id=session,
                question=args.question, authority_gap=args.authority_gap,
                blocked_work=args.blocked_work, help_question=help_question,
                exempt_basis=args.exempt_basis, tried=args.tried, grant=grant)

        if path is None:
            args.id = _create_numbered_record(Path(args.decisions), record_text)
            path = Path(args.decisions) / f"{args.id}.md"
        else:
            with _path_lock(path):
                if path.exists():
                    raise ValueError(f"decision record appeared while asking: {path}")
                _replace_locked(path, record_text(args.id))
    code = 1
    try:
        code, revision, written = _upsert(args.questions, args.decisions, args.id, text,
                                          1 if created else first_revision, sys.stderr)
    finally:
        # No question was written, so the new record would be a pending decision with no question.
        if created and code:
            path.unlink(missing_ok=True)
    if code:
        return code
    if created:
        # The panel may already hold this ID at a later revision; the record follows it.
        sync_decision_record(path, revision)
    else:
        reopen = status.status != "pending"
        # An earlier ask that wrote the panel but failed to sync may be rerun to finish.
        if (reopen and status.status != "advising" and not written
                and decision_revision(path) == revision):
            raise ValueError(f"{args.id} is {status.status} and the question is unchanged; "
                             "change the question to ask again")
        # The panel is at the version the record already names and no other panel showed
        # it: a consultation (advising, or pending after the advisor merge) asked for the
        # first time, or a rerun after an advising record's sync failed. Its question lines
        # follow the panel; an unchanged rerun of a pending record changes nothing.
        fresh_version = ((written or status.status == "advising")
                         and decision_revision(path) == revision
                         and not published_elsewhere(args.questions, args.id, revision))
        sync_decision_record(path, revision, reopen=reopen,
                             help_question=args.help_question,
                             question_id=args.id, incoming=incoming, question=args.question,
                             replace_question=fresh_version,
                             grant=_unattended_grant(args.decisions,
                                                     read_decision_session(path)))
    return _report_pending(args.questions, args.decisions, _ask_session(args.questions),
                           quiet=True)


def _report_pending(questions, decisions, session_id, quiet=False):
    """Print the pending check; 1 when anything needs fixing. ``quiet`` prints only a failure."""
    if not panel_enabled():
        if not quiet:
            print("面板未啟用，略過檢查")
        return 0
    present, missing, inconsistent, unreadable, reverse = pending_question_gaps(
        questions, decisions, session_id=session_id
    )
    if quiet and not (missing or inconsistent or unreadable or reverse):
        return 0
    if present:
        print("已找到待答題目：")
        for identifier, path in present:
            print(f"- {identifier}：{path}")
    if missing:
        print("遺漏待答題目：")
        for identifier in missing:
            print(f"- {identifier}")
    if inconsistent:
        print("狀態不一致（決策仍為 pending）：")
        for identifier, reason, path in inconsistent:
            print(f"- {identifier}：{reason}：{path}")
    if unreadable:
        print("讀不出狀態：")
        for path, reason in unreadable:
            print(f"- {path}：{reason}")
    if reverse:
        print("待答題目需處理：")
        for identifier, reason, path in reverse:
            print(f"- {identifier}：{reason}：{path}")
    if missing or inconsistent or unreadable or reverse:
        return 1
    print("沒有遺漏")
    return 0


def _warn_display(result):
    if result["status"] == "failed":
        print(f"lat-panel: sidebar not updated: {result['reason']}", file=sys.stderr)


def main(argv=None):
    args = _build_parser().parse_args(argv)
    if args.command == "board":
        return _run_board(args)
    try:
        if args.command == "question" and hasattr(args, "decisions"):
            _session_paths(args)
        if args.command == "question" and args.question_command == "upsert":
            _check_upsert_record(args)
            text = _input_section(args)
            _check_demo_pages(_question_input(text))
            code, revision, written = _upsert(args.questions, args.decisions, args.id, text)
            if not code and written:
                _sync_upserted_record(Path(args.decisions) / f"{args.id}.md", args.id,
                                      revision, text)
            return code
        if args.command == "question" and args.question_command == "ask":
            return _ask(args)
        if args.command == "question" and args.question_command == "advise":
            return _advise(args)
        if args.command == "question" and args.question_command == "approve":
            approve_answer(args.decisions, args.id, args.scope)
            print(f"{args.id} approved")
            return 0
        if args.command == "question" and args.question_command == "record-chat":
            result = record_chat_answer(args.questions, args.decisions, args.id,
                                        args.text, args.source)
            print(json.dumps(result, ensure_ascii=False))
            _warn_display(refresh_status_display(args.questions))
            return 0
        if args.command == "question" and args.question_command == "provenance":
            print(json.dumps(
                question_provenance(
                    args.questions, args.journal, args.id,
                    source_questions_path=args.source_questions,
                ),
                ensure_ascii=False,
            ))
            return 0
        if args.command == "question" and args.question_command == "section-hash":
            document = args.questions.read_text(encoding="utf-8")
            print(json.dumps({
                "id": args.id,
                "section_sha256": _section_sha256(
                    _question_section(document, args.id)
                ),
            }))
            return 0
        if args.command == "question" and args.question_command == "set-status":
            set_question_status(
                args.questions, args.id, args.revision, args.status,
                args.expected_section_sha256,
            )
            _warn_display(refresh_status_display(args.questions))
            return 0
        if args.command == "question" and args.question_command == "archive-recorded":
            if args.older_than < 0:
                raise ValueError("--older-than must be zero or greater")
            expected = args.questions.read_text(encoding="utf-8")
            archived = archive_recorded_questions(
                args.questions, args.older_than, expected_text=expected
            )
            if archived is None:
                raise ValueError("questions changed while archiving; retry")
            print(json.dumps({"archived": archived}, ensure_ascii=False))
            return 0
        if args.command == "question" and args.question_command == "cleanup":
            print(json.dumps(cleanup_questions(args.questions, args.decisions), ensure_ascii=False))
            _warn_display(refresh_status_display(args.questions))
            return 0
        if args.command == "question" and args.question_command == "resolve-help":
            resolve_help(args.decisions, args.id, args.evidence, args.location)
            try:
                cleanup = (cleanup_questions(args.questions, args.decisions)
                           if args.questions.exists() else None)
            except (OSError, ValueError) as error:
                # The record is already closed; a rerun of resolve-help would refuse it.
                _warn_display(refresh_status_display(args.questions))
                print(f"lat-panel: {args.id} is self-verified but cleanup failed: {error}; "
                      "rerun question cleanup", file=sys.stderr)
                return 1
            print(json.dumps({"id": args.id, "status": "self-verified", "cleanup": cleanup},
                             ensure_ascii=False))
            _warn_display(refresh_status_display(args.questions))
            return 0
        if args.command == "question" and args.question_command == "withdraw":
            withdraw_question(args.decisions, args.id, args.reason, args.source)
            try:
                cleanup = (cleanup_questions(args.questions, args.decisions)
                           if args.questions.exists() else None)
            except (OSError, ValueError) as error:
                # The record is already withdrawn; a rerun of withdraw would refuse it.
                _warn_display(refresh_status_display(args.questions))
                print(f"lat-panel: {args.id} is withdrawn but cleanup failed: {error}; "
                      "rerun question cleanup", file=sys.stderr)
                return 1
            print(json.dumps({"id": args.id, "status": "withdrawn", "cleanup": cleanup},
                             ensure_ascii=False))
            _warn_display(refresh_status_display(args.questions))
            return 0
        if args.command == "question" and args.question_command == "check-pending":
            return _report_pending(args.questions, args.decisions, args.session_id)
        if args.command == "bind":
            binding, replaced, legacy_ignored = bind_controller(
                args.hcom_name, args.client, args.session_id, args.workspace,
                args.herdr_workspace, args.herdr_tab, args.herdr_pane,
            )
            print(json.dumps({
                "binding": binding,
                "replaced": replaced,
                "legacy_ignored": legacy_ignored,
            }, ensure_ascii=False))
            return 0
        if args.command == "unbind":
            removed = unbind_controller(args.session_id)
            print(json.dumps({"removed": removed}))
            return 0
        if args.command == "resolve":
            binding = (
                resolve_session_binding(args.session_id)
                if args.session_id else resolve_binding(args.herdr_workspace)
            )
            print(json.dumps(binding, ensure_ascii=False))
            return 0
    except (OSError, ValueError) as error:
        print(f"lat-panel: {error}", file=sys.stderr)
        return 1
    return 2

if __name__ == "__main__":
    raise SystemExit(main())
