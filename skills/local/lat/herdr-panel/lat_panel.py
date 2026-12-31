"""Herdr bindings, chat answers and the board's JSON commands. Publish questions with lat.py ask."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
import sys

here = Path(__file__).resolve().parent
sys.path[:0] = [str(here), str(here.parent / 'scripts')]
import bindings
from bindings import (bind_controller, unbind_controller, close_controller, resolve_session_binding, resolve_binding,
                      controller_bindings, list_bindings, mark_notification_pending, mark_submit_notification_pending,
                      notification_is_pending, record_submitted_answers, refresh_status_display,
                      send_pending_notification)
from questions import (ANSWER_SOURCES, CONSENT_CLASSES, QuestionAnswer, AnswerFormatError, parse_questions,
                       malformed_submission_ids, question_section_sha256, parse_question_options,
                       question_context, question_details, question_visuals, question_recommendation,
                       parse_question_answer, render_answer_area, write_question_answer,
                       submit_question_answers, save_panel_edit, archive_recorded_questions, prune_reports,
                       record_chat_answer)
from transcript import board_launch_args, board_provider, board_tracked_pid, board_transcript
from board import (LEDGERS_SECONDS, answer_and_notify, board_answered, board_controllers,
                   board_find_answer, board_ledger_rounds, board_ledgers, board_questions,
                   board_review, board_unattended, notify_controller, unattended_tool)
import lat_preauth
import settings


def preauthorized_questions(questions, question_ids):
    """Re-evaluate the published action against current LAT 2 settings."""
    marked = set()
    try:
        binding = next(item for item in list_bindings() if Path(item["questions_path"]) == Path(questions))
        decisions = bindings._binding_decisions_path(binding)
    except (StopIteration, OSError, ValueError, KeyError):
        return marked
    for key in question_ids:
        try:
            action = lat_preauth.read_decision_action(decisions / f"{key}.md")
            if action and lat_preauth.evaluate(action[0], branch=action[1], commit=action[2],
                    workspace=binding["workspace"], session=binding["session_id"])["verdict"] == "allow":
                marked.add(key)
        except lat_preauth.DO_ERRORS:
            continue
    return marked


UNATTENDED_WRITE_SECONDS = 12


def _run_board(args):
    try:
        if args.board_command == "list":
            result, code = {"controllers": board_controllers()}, 0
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
                expected_class=args.expected_class, owner_consent=args.owner_consent,
            )
            code = 0 if result["status"] == "submitted" else 1
        elif args.board_command == "find-answer":
            result, code = board_find_answer(args.request_id, via=args.via), 0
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
            result, code = settings.board_settings(args.workspace), 0
        elif args.board_command == "unattended":
            if len(args.workspace) != len(args.session_id):
                raise ValueError("each --workspace needs one --session-id")
            result = {"unattended": board_unattended(list(zip(args.workspace, args.session_id)), args.seconds)}
            code = 0
        elif args.board_command == "review":
            result = board_review(args.workspace, args.session_id, args.seconds)
            code = 0 if result["status"] == "ok" else 1
        elif args.board_command == "close-controller":
            result = close_controller(args.session_id)
            code = 0
        elif args.board_command == "unattended-settings":
            result, code = settings.unattended_settings(args.project), 0
        elif args.board_command == "unattended-settings-write":
            result = settings.board_write(args.layer, args.project, args.expected_sha256,
                                          json.loads(args.changes), unattended=True)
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
            result = settings.board_write(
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


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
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
    question = commands.add_parser("question").add_subparsers(dest="question_command", required=True)
    record_chat = question.add_parser("record-chat", help="Record an answer the user gave in chat")
    record_chat.add_argument("--questions", required=True, type=Path)
    record_chat.add_argument("--decisions", required=True, type=Path)
    record_chat.add_argument("--id", required=True)
    record_chat.add_argument("--text", required=True, help="The user's words, verbatim")
    record_chat.add_argument("--source", required=True, help="Session and message the answer came from")
    board = commands.add_parser("board")
    board_commands = board.add_subparsers(dest="board_command", required=True)
    board_commands.add_parser("list")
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
    # An answer a service sent on the user's behalf through the board (the Morari pass or the
    # LINE agent pass), or one the user spoke to the board's voice assistant.
    answer.add_argument("--via", choices=sorted(ANSWER_SOURCES))
    answer.add_argument("--request-id")
    # The consent class the sender was shown, checked again with the revision; the LINE agent
    # must give it, and the owner's consent for any class but ordinary.
    answer.add_argument("--expected-class", choices=sorted(CONSENT_CLASSES))
    answer.add_argument("--owner-consent", action="store_true")
    find_answer = board_commands.add_parser("find-answer")
    find_answer.add_argument("--request-id", required=True)
    # Only an answer this service sent: two services may give the same ID.
    find_answer.add_argument("--via", choices=sorted(ANSWER_SOURCES))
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
    preauth_write.add_argument("--expected-sha256", help="of the settings file; a site lock operation needs none")
    preauth_write.add_argument("--changes", required=True)
    unattended = board_commands.add_parser("unattended")
    unattended.add_argument("--workspace", type=Path, action="append", default=[])
    unattended.add_argument("--session-id", action="append", default=[])
    unattended.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    review = board_commands.add_parser("review")
    review.add_argument("--workspace", required=True, type=Path)
    review.add_argument("--session-id", required=True)
    review.add_argument("--seconds", type=float, default=LEDGERS_SECONDS)
    close_controller_parser = board_commands.add_parser("close-controller")
    close_controller_parser.add_argument("--session-id", required=True)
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


def main(argv=None):
    args = _build_parser().parse_args(argv)
    if args.command == "board":
        return _run_board(args)
    try:
        if args.command == "question":
            print(json.dumps(record_chat_answer(args.questions, args.decisions, args.id, args.text,
                                                args.source), ensure_ascii=False))
            shown = refresh_status_display(args.questions)
            if shown["status"] == "failed":
                print(f"lat-panel: sidebar not updated: {shown['reason']}", file=sys.stderr)
            return 0
        if args.command == "bind":
            binding, replaced = bind_controller(
                args.hcom_name, args.client, args.session_id, args.workspace,
                args.herdr_workspace, args.herdr_tab, args.herdr_pane,
            )
            print(json.dumps({
                "binding": binding,
                "replaced": replaced,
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
