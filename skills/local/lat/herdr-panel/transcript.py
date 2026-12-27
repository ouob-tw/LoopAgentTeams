"""Standalone Claude, Codex and Antigravity (agy) transcript readers."""

import base64
from datetime import datetime
import json
import os
from pathlib import Path
import re
import sqlite3
import time


# --- Conversation history for the board ------------------------------------
TRANSCRIPT_PAGE_TEXTS = 50


_SUMMARY_LIMIT = 80


_SESSION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")


# Text that arrives as user input but was put there by a tool, not typed by a person.
_INJECTED_INPUT = re.compile(
    r"\s*(<hcom[\s>]|\[lat-watch\]|(read (any|your) unread hcom|you have unread hcom))",
    re.IGNORECASE,
)


# What HCOM delivers inside a hook: `<hcom>…` or `[request #12] sender → receiver: …`.
_HCOM_DELIVERY = re.compile(r"\s*(<hcom>|\[(?:\d+ )?(?:new message|request|inform|ack)\b[^\]]*\])")


# What the client itself wraps around output it puts into the conversation (older records
# have no `origin` to tell typed text apart).
_CLIENT_WRAPPER = re.compile(
    r"\s*(<(local-command-[a-z]+|bash-(input|stdout|stderr)|task-notification|system-reminder)>"
    r"|\[Request interrupted|Caveat: )"
)


_COMMAND_WRAPPER = re.compile(
    r"<command-name>/?([^<]*)</command-name>(?:.*?<command-args>(.*?)</command-args>)?", re.DOTALL
)


def _transcript_root(env, name, default):
    value = env.get(name)
    return Path(value) if value else Path.home() / default


def _transcript_paths(client, session_id, *, env=None):
    """Find one session's record segments, oldest first, or raise ``FileNotFoundError``.

    Claude keeps ``projects/<project>/<session>.jsonl`` under ``CLAUDE_CONFIG_DIR``
    (default ``~/.claude``); Codex keeps ``sessions/YYYY/MM/DD/rollout-*-<session>.jsonl``
    under ``CODEX_HOME`` (default ``~/.codex``), and moves old ones to
    ``archived_sessions``. A Codex resume appends ``_<UUID>`` before ``.jsonl``;
    those segments must identify this session in their opening ``session_meta``.
    agy keeps ``<session>/.system_generated/logs/`` under its ``brain`` folder in the
    home directory, with the untruncated record in ``transcript_full.jsonl``.
    """
    env = os.environ if env is None else env
    if not _SESSION_ID.fullmatch(session_id or ""):
        raise ValueError(f"not a session ID: {session_id!r}")
    if client == "claude":
        root = _transcript_root(env, "CLAUDE_CONFIG_DIR", ".claude")
        found = sorted(root.glob(f"projects/*/{session_id}.jsonl"))
        found = sorted(found, key=lambda path: path.stat().st_mtime)
        label = "Claude 的 session 紀錄檔"
    elif client == "codex":
        root = _transcript_root(env, "CODEX_HOME", ".codex")
        candidates = {}
        for folder in ("archived_sessions", "sessions/*/*/*"):
            for suffix in ("", "_*"):
                for path in root.glob(f"{folder}/rollout-*-{session_id}{suffix}.jsonl"):
                    candidates[path.name] = path
        found = [path for _, path in sorted(candidates.items())
                 if _codex_session_matches(path, session_id)]
        label = "Codex 的 rollout 紀錄檔"
    elif client == "agy":
        root = Path(env.get("HOME") or Path.home()) / ".gemini/antigravity-cli/brain"
        logs = root / session_id / ".system_generated/logs"
        found = [path for name in ("transcript_full.jsonl", "transcript.jsonl")
                 if (path := logs / name).is_file()][:1]
        label = "Antigravity 對話紀錄檔"
    else:
        raise ValueError(f"對話紀錄只支援 Claude、Codex 與 Antigravity，這個主控的 client 是 {client}")
    if not found:
        raise FileNotFoundError(f"在 {root} 找不到 session {session_id} 的{label}")
    # Claude's duplicate project records keep the existing newest-file behavior.
    return found[-1:] if client == "claude" else found


def _codex_session_matches(path, session_id):
    """Filename candidates are not identity proof for a resumed rollout.

    Legacy unsuffixed records without metadata remain readable, but an explicit
    different session ID is never accepted. Only inspect the opening complete line.
    """
    with path.open("rb") as source:
        line = source.readline()
    try:
        record = json.loads(line) if line.endswith(b"\n") else None
    except ValueError:
        record = None
    if isinstance(record, dict) and record.get("type") == "session_meta":
        payload = record.get("payload")
        if isinstance(payload, dict) and "id" in payload:
            return payload["id"] == session_id
    return path.name.endswith(f"-{session_id}.jsonl")


def transcript_path(client, session_id, *, env=None):
    """The latest record segment, also the file the board follows for new writes."""
    return _transcript_paths(client, session_id, env=env)[-1]


def _read_records(path):
    """Parse every complete JSON line; return the records and how many lines were unusable.

    A last line without its newline may still be being written, so it is neither
    used nor counted until it is complete.
    """
    return _parse_records(path.read_bytes())


def _parse_records(data):
    records, skipped = [], 0
    lines = data.split(b"\n")
    for line in lines[:-1]:
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            skipped += 1
            continue
        if isinstance(record, dict):
            records.append(record)
        else:
            skipped += 1
    return records, skipped


def _codex_rollout_id(path, session_id):
    """Reverts keep the session ID but append a new physical rollout ID."""
    return path.stem.rsplit("_", 1)[1] if "_" in path.stem else session_id


def _codex_history(paths, session_id):
    """Reconstruct only the latest branch's inherited prefixes and local records.

    Codex HistoryPosition.thread_id names a *rollout ID*, including on nested
    reverts. Its byte offset ends after the final included JSONL line; ordinals
    continue across the inherited prefix and the new physical file's metadata.
    Never guess a prefix when either boundary or its identity is inconsistent.
    """
    by_id = {_codex_rollout_id(path, session_id): path for path in paths}

    def read(path, seen, boundary=None):
        if path in seen:
            raise ValueError("Codex 的歷史來源形成循環")
        if boundary is None:
            data = path.read_bytes()
        else:
            offset, end = boundary
            if offset > path.stat().st_size:
                raise ValueError("Codex 的歷史位元組邊界超出來源")
            with path.open("rb") as source:
                data = source.read(offset)
            if len(data) != offset or (data and not data.endswith(b"\n")):
                raise ValueError("Codex 的歷史位元組邊界不完整")
        records, skipped = _parse_records(data)
        meta = records[0].get("payload", {}) if records and records[0].get("type") == "session_meta" else {}
        base = meta.get("history_base") if isinstance(meta, dict) else None
        if boundary is not None:
            # Prefixes are immutable, complete paginated records, not best-effort text.
            start = records[0].get("ordinal") if records else 0
            if (skipped or type(start) is not int or start < 0 or start + len(records) != end
                    or any(type(record.get("ordinal")) is not int or record["ordinal"] != start + index
                           for index, record in enumerate(records))):
                raise ValueError("Codex 的歷史序號與位元組邊界不一致")
        if base is None:
            return records, skipped
        if not isinstance(base, dict):
            raise ValueError("Codex 的歷史來源格式不正確")
        parent_id = base.get("thread_id")
        offset, end = base.get("end_byte_offset"), base.get("end_ordinal_exclusive")
        if (not isinstance(parent_id, str) or parent_id not in by_id
                or type(offset) is not int or offset < 0 or type(end) is not int or end < 0
                or not records or records[0].get("ordinal") != end):
            raise ValueError("Codex 的歷史來源或邊界無法核對")
        inherited, unusable = read(by_id[parent_id], seen | {path}, (offset, end))
        return inherited + records, unusable + skipped

    return read(paths[-1], set())


class _RecordError(Exception):
    """A record the client would not have written: one of its fields has the wrong type."""


def _text_field(value):
    """A field that must be text when present."""
    if value is None or isinstance(value, str):
        return value
    raise _RecordError(f"expected text, got {type(value).__name__}")


def _one_line(text, limit=_SUMMARY_LIMIT):
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


# A command made only of these characters cannot carry quoted text, expansions or redirections,
# so it is safe to show as it is.
_SAFE_COMMAND = re.compile(r"[A-Za-z0-9 \-_./:=,@+%]+")


_SAFE_ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9\-_./:=,@+%]*")


_PROGRAM = re.compile(r"[A-Za-z0-9_./+-]+")


_SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}


def _command_summary(command):
    """What a shell command shows, failing closed so that nothing it writes can show: a one-line
    command of only safe characters in full (at most 80); otherwise its program's name; otherwise
    nothing."""
    text = str(command).strip()
    if "\n" not in text and "\r" not in text and _SAFE_COMMAND.fullmatch(text):
        return _one_line(text)
    words = text.split()
    while words and _SAFE_ASSIGNMENT.fullmatch(words[0]):
        words.pop(0)
    program = os.path.basename(words[0]) if words and _PROGRAM.fullmatch(words[0]) else ""
    return _one_line(f"{program} …") if program else ""


def _codex_command(command):
    """The script of a shell-wrapped Codex command, or its arguments joined with spaces."""
    if isinstance(command, str):
        return command
    argv = [_text_field(part) or "" for part in command]
    if len(argv) >= 3 and os.path.basename(argv[0]) in _SHELLS:
        for position, flag in enumerate(argv[1:-1], start=1):
            if re.fullmatch(r"-[a-z]*c[a-z]*", flag):
                return argv[position + 1]
    return " ".join(argv)


def _shown_path(path, cwd):
    path = str(path).removeprefix("file://")
    if cwd and path.startswith(cwd.rstrip("/") + "/"):
        path = path[len(cwd.rstrip("/")) + 1:]
    return _one_line(path)


def _tool(time, name, label, detail="", error=False):
    return {"kind": "tool", "time": time, "name": name, "label": label,
            "detail": detail, "error": error}


def _injected(time, text):
    """How input a tool typed shows: a bare `<hcom>` only wakes the client and shows nothing
    (the delivery arrives separately); anything else is one notice."""
    return None if text.strip() == "<hcom>" else _notice(time, text)


# A delivery opens with a header naming its sender: `<hcom>[inform #12] lat-panel → receiver: …`.
# Only that opening header is read: later header-shaped lines can sit inside a message body (an
# agent quoting a report), so they say nothing about who sent it. The cost: a delivery that batches
# the panel's message behind another agent's is not told from the other agent's (#678).
_HCOM_SENDER = re.compile(
    r"\s*(?:<hcom>)?\[(?:\d+ )?(?:new message|request|inform|ack)\b[^\]]*\]\s*([\w.@-]+)\s*→"
)


def _hcom_notice(time, text):
    """An HCOM delivery. One from the question panel (the user's answer) is named `lat-panel`, so a
    reader can tell it from other agents' messages; the sender is the only thing read from it."""
    opening = _HCOM_SENDER.match(text)
    return _tool(time, "lat-panel" if opening and opening.group(1) == "lat-panel" else "hcom", "收到 hcom 通知")


def _notice(time, text):
    """An HCOM delivery, a LAT watch reminder or a hook's prompt, by what it says; never its content."""
    if text.lstrip().startswith("[lat-watch]"):
        return _tool(time, "lat-watch", "收到 lat-watch 提醒")
    if _HCOM_DELIVERY.match(text) or _INJECTED_INPUT.match(text):
        return _hcom_notice(time, text)
    return _tool(time, "hook", "hook 提示")


# Claude tools whose main argument is safe to show: (label, input key, is a path).
_CLAUDE_TOOLS = {
    "Bash": ("執行指令", "command", False),
    "Read": ("讀檔", "file_path", True),
    "Write": ("寫檔", "file_path", True),
    "Edit": ("改檔", "file_path", True),
    "MultiEdit": ("改檔", "file_path", True),
    "NotebookEdit": ("改檔", "notebook_path", True),
    "Grep": ("搜尋", "pattern", False),
    "Glob": ("找檔", "pattern", False),
    "WebSearch": ("搜尋網頁", "query", False),
    "WebFetch": ("讀網頁", "url", False),
    "Skill": ("使用技能", "skill", False),
    "Agent": ("召喚子 Agent", "description", False),
    "Task": ("召喚子 Agent", "description", False),
}


def _claude_tool(block, time, cwd):
    name = _text_field(block.get("name")) or "工具"
    known = _CLAUDE_TOOLS.get(name)
    arguments = block.get("input") if isinstance(block.get("input"), dict) else {}
    if not known or not isinstance(arguments.get(known[1]), str):
        return _tool(time, name, name)
    label, key, is_path = known
    value = arguments[key]
    if name == "Bash":
        detail = _command_summary(value)
    elif name == "WebFetch":
        # The query string may carry a token.
        detail = _one_line(value.split("?", 1)[0].split("#", 1)[0])
    elif is_path:
        detail = _shown_path(value, cwd)
    else:
        detail = _one_line(value)
    return _tool(time, name, label, detail)


def _claude_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            block["text"] for block in content
            if isinstance(block, dict) and block.get("type") == "text"
            and isinstance(block.get("text"), str)
        )
    return ""


def _claude_human_text(record, text):
    """What a person typed, or None for input the client or a tool put there."""
    if record.get("isMeta") or record.get("isCompactSummary") or record.get("isVisibleInTranscriptOnly"):
        return None
    origin = record.get("origin")
    if origin is not None and not isinstance(origin, dict):
        raise _RecordError("origin is not an object")
    if origin is not None:
        human = origin.get("kind") == "human"
    else:
        # Decided per record, since a resumed session can mix client versions: without an origin
        # only the client's own wrappers are not typed text. A built-in command such as `/copy`
        # then shows, which is still something the person typed.
        human = not _CLIENT_WRAPPER.match(text)
    if not human or _INJECTED_INPUT.match(text):
        return None
    wrapped = _COMMAND_WRAPPER.search(text)
    if wrapped:
        # A slash command the person typed, such as `/lat 繼續`.
        command = "/" + wrapped.group(1).strip().lstrip("/")
        arguments = (wrapped.group(2) or "").strip()
        return f"{command} {arguments}" if arguments else command
    return text


def _each_record(records, handle):
    """Turn records into items with ``handle(record, items)``; return the items and how many records
    were dropped. A record whose fields have unexpected types is dropped whole, keeping the rest."""
    items, dropped = [], 0
    for record in records:
        kept = len(items)
        try:
            handle(record, items)
        except (_RecordError, TypeError, AttributeError, KeyError, ValueError):
            del items[kept:]
            dropped += 1
    return items, dropped


def _claude_narration(block):
    text = _text_field(block.get("thinking")) or ""
    if not text.strip():
        return None
    signature = block.get("signature")
    if isinstance(signature, str):
        # Claude puts the block's label near the start of its base64 signature.
        # Look only at the header, since the rest of the signature is opaque.
        try:
            header = base64.b64decode(signature[:44], validate=True)
        except ValueError:
            header = b""
        label = re.search(rb"thinking|narration", header)
        if label and label[0] == b"thinking":
            return None
    return text


def _claude_display_text(time, text):
    return {"kind": "assistant", "time": time, "text": text, "displayOnly": True}


def _claude_items(records):
    tools, seen = {}, set()

    def handle(record, items):
        record_id = _text_field(record.get("uuid"))
        if record_id in seen or record.get("isSidechain"):
            return
        if record_id:
            seen.add(record_id)
        time, kind = _text_field(record.get("timestamp")), record.get("type")
        message = record.get("message") if isinstance(record.get("message"), dict) else {}
        content = message.get("content")
        if kind == "assistant":
            if message.get("model") == "<synthetic>":
                if record.get("isApiErrorMessage") is True and (text := _claude_text(content)).strip():
                    items.append(_claude_display_text(time, text))
                return
            if not isinstance(content, list):
                return
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and (_text_field(block.get("text")) or "").strip():
                    items.append({"kind": "assistant", "time": time, "text": block["text"]})
                elif block.get("type") == "thinking" and (text := _claude_narration(block)):
                    items.append(_claude_display_text(time, text))
                elif block.get("type") == "tool_use":
                    item = _claude_tool(block, time, _text_field(record.get("cwd")))
                    tools[_text_field(block.get("id"))] = item
                    items.append(item)
        elif kind == "system" and record.get("subtype") == "away_summary":
            text = (_text_field(record.get("content")) or "").rstrip()
            text = text.removesuffix(" (turn off recaps in /config)").rstrip()
            if text:
                items.append(_claude_display_text(time, f"離開摘要\n\n{text}"))
        elif kind == "user":
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error"):
                        if _text_field(block.get("tool_use_id")) in tools:
                            tools[block["tool_use_id"]]["error"] = True
            text = _claude_text(content)
            if not text.strip():
                return
            if text.startswith("Stop hook feedback"):
                items.append(_tool(time, "hook", "hook 提示"))
                return
            human = _claude_human_text(record, text)
            if human is not None:
                items.append({"kind": "user", "time": time, "text": human})
            elif _INJECTED_INPUT.match(text) and (notice := _injected(time, text)):
                items.append(notice)
        elif kind == "attachment" and isinstance(record.get("attachment"), dict):
            attachment = record["attachment"]
            attached = attachment.get("type")
            if attached == "queued_command":
                # Typed while the client was busy; recorded only here.
                text = _claude_text(attachment.get("prompt"))
                origin = attachment.get("origin")
                human = isinstance(origin, dict) and origin.get("kind") == "human"
                if attachment.get("commandMode") != "prompt" or not human or not text.strip():
                    return
                if not _INJECTED_INPUT.match(text):
                    items.append({"kind": "user", "time": time, "text": text})
                elif notice := _injected(time, text):
                    items.append(notice)
            elif attached in ("hook_additional_context", "hook_system_message"):
                value = attachment.get("content")
                text = "\n".join(map(str, value)) if isinstance(value, list) else str(value or "")
                items.append(_notice(time, text))

    return _each_record(records, handle)


def _codex_text(content):
    if not isinstance(content, list):
        return ""
    return "".join(
        _text_field(part.get("text")) or "" for part in content if isinstance(part, dict)
    )


def _codex_item(item, time, cwd):
    kind = item.get("type")
    if kind == "UserMessage":
        text = _codex_text(item.get("content"))
        if not text.strip():
            return None
        if _INJECTED_INPUT.match(text):
            return _injected(time, text)
        return {"kind": "user", "time": time, "text": text}
    if kind == "AgentMessage":
        text = _codex_text(item.get("content"))
        return {"kind": "assistant", "time": time, "text": text} if text.strip() else None
    failed = item.get("status") in ("failed", "declined")
    if kind == "CommandExecution":
        command = item.get("command")
        command = _codex_command(command) if isinstance(command, (str, list)) else _text_field(command)
        error = failed or item.get("exit_code") not in (0, None)
        return _tool(time, "exec", "執行指令", _command_summary(command or ""), error)
    if kind == "FileChange":
        changes = item.get("changes") if isinstance(item.get("changes"), dict) else {}
        paths = [_shown_path(path, cwd) for path in changes]
        detail = paths[0] if len(paths) == 1 else (f"{paths[0]} 等 {len(paths)} 個檔案" if paths else "")
        return _tool(time, "apply_patch", "改檔", detail, failed)
    if kind == "ImageView" and isinstance(item.get("path"), str):
        return _tool(time, "view_image", "看圖", _shown_path(item["path"], cwd))
    if kind == "McpToolCall":
        name = f"{_text_field(item.get('server'))}.{_text_field(item.get('tool'))}"
        return _tool(time, "mcp", "MCP 工具", _one_line(name), failed)
    if kind == "HookPrompt":
        return _tool(time, "hook", "hook 提示")
    if kind in ("Reasoning", "SubAgentActivity", None):
        return None
    kind = _text_field(kind)
    return _tool(time, kind, kind, "", failed)


class _SubAgentThread(Exception):
    """The rollout is a sub-agent's own thread, not a conversation with the person."""


def _codex_items(records):
    cwd = None

    def handle(record, items):
        nonlocal cwd
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        time = _text_field(record.get("timestamp"))
        if record.get("type") == "session_meta":
            if isinstance(payload.get("source"), dict) and "subagent" in payload["source"]:
                raise _SubAgentThread
            cwd = _text_field(payload.get("cwd"))
        elif record.get("type") == "event_msg" and payload.get("type") == "item_completed":
            item = payload.get("item")
            entry = _codex_item(item, time, cwd) if isinstance(item, dict) else None
            if entry:
                items.append(entry)
        elif (
            record.get("type") == "response_item" and payload.get("type") == "message"
            and payload.get("role") == "developer"
        ):
            developer = _codex_text(payload.get("content"))
            if developer.lstrip().startswith("<hcom>"):
                items.append(_hcom_notice(time, developer))

    try:
        return _each_record(records, handle)
    except _SubAgentThread:
        return [], 0


# agy tools whose main argument is safe to show: (label, argument keys, kind of value).
_AGY_TOOLS = {
    "run_command": ("執行指令", ("CommandLine",), "command"),
    "read_file": ("讀檔", ("Path",), "path"),
    "view_file": ("讀檔", ("AbsolutePath", "File"), "path"),
    "view_file_outline": ("讀檔", ("AbsolutePath", "File"), "path"),
    "view_code_item": ("讀檔", ("File", "AbsolutePath"), "path"),
    "write_file": ("寫檔", ("Path",), "path"),
    "write_to_file": ("寫檔", ("TargetFile", "AbsolutePath"), "path"),
    "edit_file": ("改檔", ("Path",), "path"),
    "replace_file_content": ("改檔", ("TargetFile", "AbsolutePath"), "path"),
    "multi_replace_file_content": ("改檔", ("TargetFile", "AbsolutePath"), "path"),
    "grep_search": ("搜尋", ("Query",), "text"),
    "find_by_name": ("找檔", ("Pattern",), "text"),
    "list_dir": ("看資料夾", ("DirectoryPath",), "path"),
    "search_web": ("搜尋網頁", ("query", "Query"), "text"),
    "read_url_content": ("讀網頁", ("Url", "url"), "url"),
}


def _agy_tool(call, time):
    name = _text_field(call.get("name")) or "工具"
    arguments = call.get("args") if isinstance(call.get("args"), dict) else {}
    if name == "ask_question" and isinstance(questions := arguments.get("questions"), list):
        detail = " ／ ".join(_one_line(question["question"]) for question in questions
                            if isinstance(question, dict) and isinstance(question.get("question"), str))
        return _tool(time, name, "提問", detail)
    label, keys, kind = _AGY_TOOLS.get(name, (name, (), "text"))
    value = next((arguments[key] for key in keys if isinstance(arguments.get(key), str)), "")
    if kind == "command":
        detail = _command_summary(value)
    elif kind == "path":
        detail = _shown_path(value, None)
    elif kind == "url":
        detail = _one_line(value.split("?", 1)[0].split("#", 1)[0])
    else:
        detail = _one_line(value)
    return _tool(time, name, label, detail)


_AGY_REQUEST = re.compile(r"<USER_REQUEST>\n?(.*?)\n?</USER_REQUEST>", re.DOTALL)


# How agy words a hook's message to the model, inside the last <SYSTEM_MESSAGE> of the record.
_AGY_HOOK = re.compile(
    r".*<SYSTEM_MESSAGE>\s*(?:Stop hook blocked termination:|"
    r"The following system message was injected by a \w+ hook:)(.*?)(?:</SYSTEM_MESSAGE>\s*)?", re.DOTALL
)


_HCOM_NOTES = re.compile(r"<hcom_system_context>.*?(?:</hcom_system_context>|\Z)", re.DOTALL)
_AGY_BOARD_ANSWER = ("tool call denied by pre-tool hook: "
                     "使用者已在 LAT 看板作答，請依照以下答案繼續，無須重問。看板答案：")


def _agy_board_answer(tool, record):
    error = _text_field(record.get("error")) or ""
    if tool["name"] != "ask_question" or not error.startswith(_AGY_BOARD_ANSWER):
        return False
    try:
        answers = json.loads(error[len(_AGY_BOARD_ANSWER):])
    except ValueError:
        return False
    if not isinstance(answers, dict) or not answers or not all(isinstance(answer, str) for answer in answers.values()):
        return False
    tool["detail"] = " ／ ".join(f"{question} → {answer}" for question, answer in answers.items())
    return True


def _agy_system(content, time):
    """A hook's message as a notice; hcom's session notes and agy's own messages show nothing."""
    hook = _AGY_HOOK.fullmatch(content)
    text = _HCOM_NOTES.sub("", hook.group(1)).strip() if hook else ""
    if not text:
        return None
    delivery = re.search(r"<hcom>\s*\[", text)
    return _hcom_notice(time, text[delivery.start():]) if delivery else _tool(time, "hook", "hook 提示")


def _agy_items(records):
    waiting = []  # The latest reply's tools without a result yet; agy writes results in call order.

    def handle(record, items):
        kind, time = record.get("type"), _text_field(record.get("created_at"))
        content = _text_field(record.get("content")) or ""
        if kind == "USER_INPUT":
            request = _AGY_REQUEST.search(content)
            text = (request.group(1) if request else content).strip()
            if _INJECTED_INPUT.match(text) or _HCOM_DELIVERY.match(text):
                if notice := _injected(time, text):
                    items.append(notice)
            elif text:
                items.append({"kind": "user", "time": time, "text": text})
        elif kind == "SYSTEM_MESSAGE":
            if notice := _agy_system(content, time):
                items.append(notice)
        elif kind == "PLANNER_RESPONSE":
            if content.strip():
                items.append({"kind": "assistant", "time": time, "text": content})
            calls = record.get("tool_calls")
            tools = [_agy_tool(call, time) for call in calls if isinstance(call, dict)] if isinstance(calls, list) else []
            items.extend(tools)
            waiting[:] = tools
        elif kind == "GENERIC" and waiting:
            tool = waiting.pop(0)
            if not _agy_board_answer(tool, record):
                tool["error"] = record.get("status") == "ERROR" or record.get("exit_code") not in (0, None)

    return _each_record(records, handle)


_AGY_EFFORT = re.compile(r"(.+)-(none|minimal|low|medium|high|xhigh|max)")


def _agy_current(records):
    """The last reply's model, recorded with its effort as in ``gemini-4-neon-high``; its turn
    starts at the prompt before it."""
    current, prompt_time = None, None
    for record in records:
        time = record.get("created_at") if isinstance(record.get("created_at"), str) else None
        model = record.get("model")
        if record.get("type") == "USER_INPUT":
            prompt_time = time
        elif record.get("type") == "PLANNER_RESPONSE" and isinstance(model, str) and model:
            parts = _AGY_EFFORT.fullmatch(model)
            current = {"model": parts.group(1) if parts else model, "effort": parts.group(2) if parts else None,
                       "time": prompt_time or time}
    return current


def _claude_current(records):
    """The last attributable request or reply's model and effort."""
    current, prompt_time = None, None
    for record in records:
        if record.get("isSidechain"):
            continue
        time = record.get("timestamp") if isinstance(record.get("timestamp"), str) else None
        message = record.get("message") if isinstance(record.get("message"), dict) else {}
        if record.get("type") == "user":
            content = message.get("content")
            is_result = isinstance(content, list) and any(
                isinstance(block, dict) and block.get("type") == "tool_result" for block in content
            )
            if not is_result:
                prompt_time = time
        elif record.get("type") == "api-request":
            params = record.get("params")
            output = params.get("output_config") if isinstance(params, dict) else None
            model = params.get("model") if isinstance(params, dict) else None
            effort = output.get("effort") if isinstance(output, dict) else None
            if (isinstance(model, str) and re.fullmatch(r"claude-[a-z0-9.-]+", model)
                    and effort in ("low", "medium", "high", "xhigh", "max") and time):
                current = {"model": model, "effort": effort, "time": time}
        elif record.get("type") == "assistant":
            model = message.get("model")
            if not isinstance(model, str) or not model or model == "<synthetic>":
                continue
            effort = record.get("effort")
            if not isinstance(effort, str) and current and current["model"] == model and current["time"] and prompt_time:
                if current["time"] >= prompt_time:
                    continue
            current = {"model": model, "effort": effort if isinstance(effort, str) else None,
                       "time": prompt_time or time}
    return current


def _codex_current(records):
    """The last turn context's model and effort; the turn starts when it was written."""
    current = None
    for record in records:
        payload = record.get("payload")
        if record.get("type") != "turn_context" or not isinstance(payload, dict):
            continue
        model, effort = payload.get("model"), payload.get("effort")
        if not isinstance(model, str) or not model:
            continue
        time = record.get("timestamp")
        current = {"model": model, "effort": effort if isinstance(effort, str) else None,
                   "time": time if isinstance(time, str) else None}
    return current


def _amount(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _codex_usage(records):
    """Context use, quota and prompt cache from the last ``token_count`` events: the context is
    the last request's input over the model's window, the cache hit its cached share of that
    input, and each quota window is named by its length. None when there is nothing to show."""
    info, limits = None, None
    for record in records:
        payload = record.get("payload")
        if record.get("type") != "event_msg" or not isinstance(payload, dict):
            continue
        if payload.get("type") != "token_count":
            continue
        if isinstance(payload.get("info"), dict):
            info = payload["info"]
        # Other limits, such as ``premium``, come with their own events and are not the plan's quota.
        given = payload.get("rate_limits")
        if isinstance(given, dict) and given.get("limit_id") in (None, "codex"):
            limits = given
    usage = {"context": None, "limits": [], "cache": None}
    last = info.get("last_token_usage") if info else None
    if isinstance(last, dict):
        given, cached = _amount(last.get("input_tokens")), _amount(last.get("cached_input_tokens"))
        window = _amount(info.get("model_context_window"))
        if given is not None and window:
            usage["context"] = given / window * 100
            usage["tokens"] = given
        if given and cached is not None:
            # Codex does not tell when its cache expires.
            usage["cache"] = {"warm": True, "hit": cached / given, "expires": None}
    for name in ("primary", "secondary"):
        limit = limits.get(name) if limits else None
        if not isinstance(limit, dict):
            continue
        minutes, used = _amount(limit.get("window_minutes")), _amount(limit.get("used_percent"))
        if minutes and used is not None:
            usage["limits"].append({"minutes": minutes, "used": used})
    return usage if usage["context"] is not None or usage["limits"] or usage["cache"] else None


def _agy_usage(session_id, env=None):
    """Context use from agy's status-line recorder, keyed by its brain folder ID."""
    env = os.environ if env is None else env
    state = env.get("XDG_STATE_HOME") or Path(env.get("HOME") or Path.home()) / ".local/state"
    folder = Path(env.get("LAT_USAGE_DIR") or Path(state) / "lat/usage")
    try:
        with (folder / f"{session_id}.json").open(encoding="utf-8") as stream:
            snapshot = json.load(stream)
    except (OSError, ValueError, TypeError):
        return None
    context = snapshot.get("context_window") if isinstance(snapshot, dict) else None
    used = context.get("used_percentage") if isinstance(context, dict) else None
    if _amount(used) is None:
        return None
    usage = {"context": used, "limits": [], "cache": None}
    tokens = _amount(context.get("total_input_tokens"))
    if tokens is not None:
        usage["tokens"] = tokens
    return usage


def _claude_permission(records):
    """The permission mode of the last prompt, which Claude writes on each one: a mode changed
    since shows from the next prompt on."""
    permission = None
    for record in records:
        if record.get("isSidechain") or record.get("type") != "user":
            continue
        mode = record.get("permissionMode")
        if isinstance(mode, str) and mode:
            permission = {"mode": mode}
    return permission


def _codex_permission(records):
    """The last turn context's approval policy, sandbox type and approvals reviewer (None when it
    has none)."""
    permission = None
    for record in records:
        payload = record.get("payload")
        if record.get("type") != "turn_context" or not isinstance(payload, dict):
            continue
        approval, sandbox = payload.get("approval_policy"), payload.get("sandbox_policy")
        if isinstance(sandbox, dict):
            sandbox = sandbox.get("type")
        if not isinstance(approval, str) or not approval:
            continue
        reviewer = payload.get("approvals_reviewer")
        permission = {"approval": approval,
                      "sandbox": sandbox if isinstance(sandbox, str) and sandbox else None,
                      "reviewer": reviewer if isinstance(reviewer, str) and reviewer else None}
    return permission


# Per client: the items of a record, its latest settings, usage and permission mode.
_CLIENT_READERS = {
    "claude": (_claude_items, _claude_current, lambda records: None, _claude_permission),
    "codex": (_codex_items, _codex_current, _codex_usage, _codex_permission),
    "agy": (_agy_items, _agy_current, lambda records: None, lambda records: None),
}


def current_settings(client, records):
    """The model and effort the latest turn ran with, and when that turn started; None when
    the record has no turn yet. A record with a field of the wrong type is passed over."""
    return _CLIENT_READERS[client][1](records)


_BARE_LABEL = re.compile(r"DECIDE:(?!.*\br[0-9]+\b).*")


def _above_label(text):
    return text.rstrip().rpartition("\n")[0].rstrip()


def _name_cards(items, session_id, env):
    """Link historical label cards to their replies using the IDs and times in their reports (#975)."""
    replies = [item for item in items if item["kind"] == "assistant" and not item.get("displayOnly")
               and item["text"].rstrip().rpartition("\n")[2].startswith("DECIDE:")]
    if not any(_BARE_LABEL.fullmatch(item["text"].rstrip().rpartition("\n")[2]) for item in replies):
        return
    env = os.environ if env is None else env
    state = env.get("XDG_STATE_HOME") or Path(env.get("HOME") or Path.home()) / ".local/state"
    folder = Path(env.get("LAT_REPORTS_DIR") or Path(state) / "lat/reports")
    named = {}
    try:
        with (folder / f"{session_id}.jsonl").open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    report = json.loads(line)
                    if report["tag"] == "DECIDE":
                        named.setdefault(_above_label(report["message"]), []).append(
                            (datetime.fromisoformat(report["time"]), report["message"]))
                except (ValueError, LookupError, TypeError, AttributeError):
                    continue
    except OSError:
        return
    # The same words can be sent twice: a reply's report comes after it and before its next copy.
    later = {}
    for item in reversed(replies):
        body = _above_label(item["text"])
        try:
            said = datetime.fromisoformat(item["time"])
            if not _BARE_LABEL.fullmatch(item["text"].rstrip().rpartition("\n")[2]):
                later[body] = said
                continue
            at, item["text"] = next(((at, message) for at, message in named.get(body, ())
                                     if said <= at and (body not in later or at < later[body])), (None, item["text"]))
            if at:
                item["time"] = at.isoformat().replace("+00:00", "Z")
        except (ValueError, TypeError):
            continue
        later[body] = said


def board_transcript(client, session_id, *, before=None, limit=TRANSCRIPT_PAGE_TEXTS, env=None):
    """One page of a session's conversation, read from the client's own record.

    Items are the person's messages (``user``), the controller's text replies
    (``assistant``) and one line per operation in between (``tool``), oldest
    first; each has ``seq``, its position in the whole conversation. A page holds
    the last ``limit`` user messages and replies before ``before`` (the end when None),
    plus operations and display-only text in that range, so pages never overlap
    or leave a gap.
    ``before`` in the result is the cursor for the page just earlier, or None
    when this one starts the conversation. ``skipped`` counts unusable lines:
    ones that are not JSON objects, and records whose fields have the wrong types.
    ``current`` is ``current_settings`` of the whole record, whatever the page.
    ``usage`` is a Codex record's context use, quota and prompt cache
    (``_codex_usage``); None for Claude and agy, whose records do not hold them.
    ``permission`` is the latest turn's permission mode: ``{"mode"}`` for Claude,
    ``{"approval", "sandbox", "reviewer"}`` for Codex; None when the record has none.
    """
    paths = _transcript_paths(client, session_id, env=env)
    path = paths[-1]
    records, skipped = _codex_history(paths, session_id) if client == "codex" else _read_records(path)
    read_items, _, read_usage, read_permission = _CLIENT_READERS[client]
    items, dropped = read_items(records)
    skipped += dropped
    for seq, item in enumerate(items):
        item["seq"] = seq
    _name_cards(items, session_id, env)
    end = len(items) if before is None else max(0, min(before, len(items)))
    # Display-only text must not push replies off the latest page used to detect decisions.
    texts = [item["seq"] for item in items[:end] if item["kind"] != "tool" and not item.get("displayOnly")]
    start = texts[-limit] if len(texts) > limit else 0
    return {
        "status": "ok",
        "path": str(path),
        "items": items[start:end],
        "before": start or None,
        "skipped": skipped,
        "current": current_settings(client, records),
        "usage": _agy_usage(session_id, env) if client == "agy" else read_usage(records),
        "permission": read_permission(records),
        **({"revision": _codex_rollout_id(path, session_id)} if client == "codex" else {}),
    }


def codex_provider(records):
    """The model provider a Codex session goes through now, or None when it records none.

    A resume with another provider leaves ``session_meta`` as it was and records the new
    one only in ``thread_settings_applied`` events, so the latest of those wins and the
    ``session_meta`` line is the fallback.
    """
    applied = started = None
    for record in records:
        payload = record.get("payload")
        if not isinstance(payload, dict):
            continue
        if record.get("type") == "session_meta":
            provider = payload.get("model_provider")
            if isinstance(provider, str) and provider and started is None:
                started = provider
        elif payload.get("type") == "thread_settings_applied":
            settings = payload.get("thread_settings")
            provider = settings.get("model_provider_id") if isinstance(settings, dict) else None
            if isinstance(provider, str) and provider:
                applied = provider
    return applied or started


def board_provider(client, session_id, *, env=None):
    """The provider a Codex session goes through now (``codex_provider``); ``None`` when its record
    names none or the client is not Codex."""
    path = transcript_path(client, session_id, env=env)
    records, _ = _read_records(path)
    return {"status": "ok", "provider": codex_provider(records) if client == "codex" else None}


def _unknown_args(reason):
    return {"status": "unknown", "reason": reason}


def board_launch_args(session_id, *, env=None):
    """The arguments hcom stored for the launch of the agent with this session ID.

    hcom 0.7.29 keeps them as a JSON list in the ``launch_args`` column of its
    ``instances`` table, in ``hcom.db`` under ``HCOM_DIR`` (default ``~/.hcom``).
    That is hcom's internal data, so it is opened read-only, and anything not in
    that shape is reported as unknown rather than guessed at.
    """
    env = os.environ if env is None else env
    root = Path(env["HCOM_DIR"]) if env.get("HCOM_DIR") else Path.home() / ".hcom"
    path = root / "hcom.db"
    if not path.is_file():
        return _unknown_args(f"找不到 hcom 的資料庫 {path}")
    try:
        connection = sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)
        try:
            row = connection.execute(
                "select launch_args from instances where session_id = ?", (session_id,)
            ).fetchone()
        finally:
            connection.close()
    except sqlite3.Error as error:
        return _unknown_args(f"hcom 的資料庫讀不出來：{error}")
    if row is None:
        return _unknown_args(f"hcom 沒有 session {session_id} 的 Agent")
    value = row[0]
    if value in (None, ""):
        return {"status": "ok", "args": []}
    try:
        args = json.loads(value) if isinstance(value, str) else None
    except ValueError:
        args = None
    if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
        return _unknown_args("hcom 記下的啟動參數不是預期的格式")
    return {"status": "ok", "args": args}


def board_tracked_pid(session_id, names, *, env=None):
    """Whether hcom has a PID for the agent with this session ID and one of these names.

    hcom 0.7.31 keeps it in the ``pid`` column of its ``instances`` table, the same row as
    ``launch_args``; ``hcom start --as`` leaves it NULL, and ``hcom kill`` then refuses the agent.
    Read on its own, so that a later hcom without the column cannot break ``board launch-args``.
    Opened read-only and given up at once when locked. The answer is ``none`` (NULL), ``set`` (a
    positive whole number) or ``unknown`` with a reason: no row, more than one, another name, any
    other value, or a database or table that cannot be read. The PID itself is never printed.
    """
    env = os.environ if env is None else env
    root = Path(env["HCOM_DIR"]) if env.get("HCOM_DIR") else Path.home() / ".hcom"
    path = root / "hcom.db"
    if not path.is_file():
        return _unknown_args("找不到 hcom 的資料庫")
    try:
        connection = sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=0)
        try:
            rows = connection.execute(
                "select name, pid from instances where session_id = ?", (session_id,)
            ).fetchall()
        finally:
            connection.close()
    except sqlite3.Error as error:
        return _unknown_args(f"hcom 的資料庫讀不出來：{error}")
    if len(rows) != 1:
        return _unknown_args(f"hcom 有 {len(rows)} 筆這段對話的紀錄")
    name, pid = rows[0]
    if name not in names:
        return _unknown_args("hcom 記的名稱不是這個 Agent 的")
    if pid is None:
        return {"status": "ok", "pid": "none"}
    if type(pid) is int and pid > 0:
        return {"status": "ok", "pid": "set"}
    return _unknown_args("hcom 記的 PID 不是預期的格式")
